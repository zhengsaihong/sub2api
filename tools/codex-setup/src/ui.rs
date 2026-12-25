use crate::config;
use std::{env, path::PathBuf, ptr::null_mut};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::*,
        Graphics::{
            Gdi::*,
            GdiPlus::{GdiplusShutdown, GdiplusStartup, GdiplusStartupInput},
        },
        System::LibraryLoader::GetModuleHandleW,
        UI::{
            Controls::{DRAWITEMSTRUCT, EM_GETMODIFY, EM_SETCUEBANNER, EM_SETSEL},
            Input::KeyboardAndMouse::{GetFocus, GetKeyState, VK_INSERT, VK_SHIFT},
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::*,
        },
    },
};

const TITLE: i32 = 101;
const STATUS: i32 = 102;
const ENDPOINT: i32 = 103;
const MODEL: i32 = 113;
const KEY_LABEL: i32 = 104;
const KEY: i32 = 105;
const RESTORE: i32 = 106;
// Each frame in app.rc sits behind its native edit and has the edit's ID + 100.
const FRAME_OFFSET: i32 = 100;

fn config_path() -> Result<PathBuf, String> {
    let home = PathBuf::from(env::var_os("USERPROFILE").ok_or("未找到 Windows 用户目录。")?)
        .join(".codex");
    if !home.is_absolute() {
        return Err("Codex 配置目录必须是绝对路径。".into());
    }
    Ok(home.join("config.toml"))
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

unsafe fn refresh(hwnd: HWND) {
    show_status(hwnd, config_path().and_then(|path| config::status(&path)));
}

unsafe fn show_status(hwnd: HWND, status: Result<config::Status, String>) {
    use config::Status;
    let state = match &status {
        Ok(Status::Unconfigured) => "尚未配置",
        Ok(Status::Custom | Status::Api { key: None, .. }) => "自定义接口",
        Ok(Status::Official) => "官方模式",
        Ok(Status::Api { .. }) => "API 模式",
        Err(_) => "需检查配置",
    };
    let (url, model, key) = match &status {
        Ok(Status::Api { url, model, key }) => (
            url.as_str(),
            model.as_deref().unwrap_or(config::DEFAULT_MODEL),
            key.as_deref().unwrap_or_default(),
        ),
        _ => ("", config::DEFAULT_MODEL, ""),
    };
    SetDlgItemTextW(hwnd, STATUS, wide(&format!("当前 · {state}")).as_ptr());
    SetDlgItemTextW(hwnd, ENDPOINT, wide(url).as_ptr());
    SetDlgItemTextW(hwnd, MODEL, wide(model).as_ptr());
    SetDlgItemTextW(hwnd, KEY, wide(key).as_ptr());
    // Mark only the value loaded from disk. Typing or pasting clears this flag.
    SetWindowLongPtrW(
        GetDlgItem(hwnd, KEY),
        GWLP_USERDATA,
        (!key.is_empty()) as isize,
    );
}

unsafe fn input(hwnd: HWND, id: i32) -> String {
    let len = GetWindowTextLengthW(GetDlgItem(hwnd, id));
    let mut buf = vec![0; len as usize + 1];
    let n = GetDlgItemTextW(hwnd, id, buf.as_mut_ptr(), len + 1);
    String::from_utf16_lossy(&buf[..n as usize])
}

unsafe extern "system" fn key_edit(
    hwnd: HWND,
    msg: u32,
    wp: WPARAM,
    lp: LPARAM,
    id: usize,
    _: usize,
) -> LRESULT {
    // An API key is pasted as a whole. Let the native edit handle the clipboard.
    const CTRL_V: usize = 0x16;
    if msg == WM_PASTE
        || (msg == WM_CHAR && wp == CTRL_V)
        || (msg == WM_KEYDOWN && wp == VK_INSERT as usize && GetKeyState(VK_SHIFT as i32) < 0)
    {
        SendMessageW(hwnd, EM_SETSEL, 0, -1);
    } else if msg == WM_NCDESTROY {
        RemoveWindowSubclass(hwnd, Some(key_edit), id);
    }
    DefSubclassProc(hwnd, msg, wp, lp)
}

unsafe fn apply(hwnd: HWND, restore: bool) -> Result<String, String> {
    let path = config_path()?;
    let settings = (!restore).then(|| config::Settings {
        url: input(hwnd, ENDPOINT),
        model: input(hwnd, MODEL),
        key: input(hwnd, KEY),
    });
    if let Some(input) = &settings {
        let model_edited = SendDlgItemMessageW(hwnd, MODEL, EM_GETMODIFY, 0, 0) != 0;
        if GetWindowLongPtrW(GetDlgItem(hwnd, KEY), GWLP_USERDATA) != 0
            && !matches!(config::status(&path), Ok(config::Status::Api { url, key: Some(key), model })
                if url == input.url && key == input.key
                    && (model_edited || model.as_deref().unwrap_or(config::DEFAULT_MODEL) == input.model))
        {
            refresh(hwnd);
            return Err("配置已在其他窗口更改，已重新读取。请核对后再保存。".into());
        }
    }
    let saved = match config::save(&path, settings.as_ref()) {
        Ok(status) => status,
        Err(e) => {
            if restore {
                refresh(hwnd);
            }
            return Err(format!("{e}\n\n{}", path.display()));
        }
    };
    let message = match saved {
        config::Status::Unconfigured => "尚无配置文件，无需恢复。",
        config::Status::Official => {
            "已切换到官方接口，保留原登录状态。如需使用 ChatGPT 账号，请重启 Codex 后确认登录方式。"
        }
        config::Status::Api { .. } => "已保存并核对自定义配置。请重新打开 Codex，新建对话测试。",
        config::Status::Custom => return Err("请检查当前自定义配置。".into()),
    };
    show_status(hwnd, Ok(saved));
    Ok(format!("{message}\n\n配置文件路径\n{}", path.display()))
}

unsafe fn draw_frame(item: &DRAWITEMSTRUCT, focused: bool) {
    use windows_sys::Win32::Graphics::GdiPlus::*;
    let rect = &item.rcItem;
    FillRect(item.hDC, rect, GetStockObject(WHITE_BRUSH) as _);
    let width = (rect.right - rect.left) as f32;
    let height = (rect.bottom - rect.top) as f32;
    let scale = height / 46.0;
    let inset = 2.5 * scale;
    let diameter = 16.0 * scale;
    let right = width - inset - diameter;
    let bottom = height - inset - diameter;
    let mut graphics = null_mut();
    let mut path = null_mut();
    GdipCreateFromHDC(item.hDC, &mut graphics);
    GdipSetSmoothingMode(graphics, SmoothingModeAntiAlias);
    GdipCreatePath(FillModeAlternate, &mut path);
    for (x, y, angle) in [
        (inset, inset, 180.),
        (right, inset, 270.),
        (right, bottom, 0.),
        (inset, bottom, 90.),
    ] {
        GdipAddPathArc(path, x, y, diameter, diameter, angle, 90.);
    }
    GdipClosePathFigure(path);
    let stroke = |color, weight: f32| {
        let mut pen = null_mut();
        GdipCreatePen1(color, weight * scale, UnitPixel, &mut pen);
        GdipDrawPath(graphics, pen, path);
        GdipDeletePen(pen);
    };
    if focused {
        stroke(0xffe0eaff, 5.);
        stroke(0xff326bee, 1.6);
    } else {
        stroke(0xffc5d2e5, 1.);
    }
    GdipDeletePath(path);
    GdipDeleteGraphics(graphics);
}

unsafe extern "system" fn dialog(hwnd: HWND, msg: u32, wp: WPARAM, lp: LPARAM) -> isize {
    match msg {
        WM_INITDIALOG => {
            let icon = LoadIconW(GetModuleHandleW(null_mut()), 1 as _);
            SendMessageW(hwnd, WM_SETICON, ICON_BIG as usize, icon as _);
            let mut font = LOGFONTW::default();
            GetObjectW(
                SendMessageW(hwnd, WM_GETFONT, 0, 0) as _,
                size_of::<LOGFONTW>() as _,
                (&mut font as *mut LOGFONTW).cast(),
            );
            font.lfHeight = font.lfHeight * 14 / 10;
            font.lfWeight = FW_BOLD as i32;
            let title_font = CreateFontIndirectW(&font);
            SendDlgItemMessageW(hwnd, TITLE, WM_SETFONT, title_font as _, 1);
            SetWindowLongPtrW(hwnd, GWLP_USERDATA, title_font as _);
            SetWindowSubclass(GetDlgItem(hwnd, KEY), Some(key_edit), 1, 0);
            SendDlgItemMessageW(hwnd, KEY, EM_SETCUEBANNER, 1, w!("粘贴 API Key") as _);
            refresh(hwnd);
            PostMessageW(hwnd, WM_NEXTDLGCTL, GetDlgItem(hwnd, KEY) as _, 1);
        }
        WM_CTLCOLORDLG => return GetStockObject(WHITE_BRUSH) as _,
        WM_DRAWITEM => {
            let edit = GetDlgItem(hwnd, wp as i32 - FRAME_OFFSET);
            draw_frame(&*(lp as *const DRAWITEMSTRUCT), GetFocus() == edit);
        }
        WM_CTLCOLOREDIT => {
            SetTextColor(wp as _, 0x462812);
            SetBkColor(wp as _, 0xffffff);
            return GetStockObject(WHITE_BRUSH) as _;
        }
        WM_CTLCOLORSTATIC => {
            let color = match GetDlgCtrlID(lp as _) {
                TITLE | KEY_LABEL | 111 | 112 => 0x372413,
                STATUS => 0x685500,
                _ => 0x705b48,
            };
            SetTextColor(wp as _, color);
            SetBkMode(wp as _, TRANSPARENT as _);
            return GetStockObject(WHITE_BRUSH) as _;
        }
        WM_COMMAND => match (wp & 0xffff) as i32 {
            ENDPOINT if (wp >> 16) as u32 == EN_CHANGE => {
                SetDlgItemTextW(hwnd, KEY, w!(""));
            }
            KEY if (wp >> 16) as u32 == EN_CHANGE => {
                SetWindowLongPtrW(GetDlgItem(hwnd, KEY), GWLP_USERDATA, 0);
            }
            id @ (ENDPOINT | MODEL | KEY)
                if matches!((wp >> 16) as u32, EN_SETFOCUS | EN_KILLFOCUS) =>
            {
                InvalidateRect(GetDlgItem(hwnd, id + FRAME_OFFSET), null_mut(), 0);
            }
            id if matches!(id - FRAME_OFFSET, ENDPOINT | MODEL | KEY) => {
                SendMessageW(
                    hwnd,
                    WM_NEXTDLGCTL,
                    GetDlgItem(hwnd, id - FRAME_OFFSET) as _,
                    1,
                );
            }
            IDOK | RESTORE => {
                let restore = wp as i32 == RESTORE;
                if restore
                    && MessageBoxW(
                        hwnd,
                        w!("将清除自定义接口、模型和密钥，不保留备份。确定恢复官方模式吗？"),
                        w!("恢复官方模式"),
                        MB_YESNO | MB_DEFBUTTON2 | MB_ICONQUESTION,
                    ) != IDYES
                {
                    return 1;
                }
                let result = apply(hwnd, restore);
                let (msg, icon) = match result {
                    Ok(s) => (s, MB_ICONINFORMATION),
                    Err(s) => (s, MB_ICONWARNING),
                };
                MessageBoxW(hwnd, wide(&msg).as_ptr(), w!("Codex 配置助手"), icon);
            }
            IDCANCEL => {
                EndDialog(hwnd, 0);
            }
            _ => return 0,
        },
        WM_DESTROY => {
            DeleteObject(GetWindowLongPtrW(hwnd, GWLP_USERDATA) as _);
        }
        _ => return 0,
    }
    1
}

pub fn run() {
    unsafe {
        let mut token = 0;
        let startup = GdiplusStartupInput {
            GdiplusVersion: 1,
            ..Default::default()
        };
        if GdiplusStartup(&mut token, &startup, null_mut()) != 0 {
            MessageBoxW(
                null_mut(),
                w!("无法初始化 Windows 图形组件。"),
                w!("Codex 配置助手"),
                MB_ICONERROR,
            );
            return;
        }
        if DialogBoxParamW(
            GetModuleHandleW(null_mut()),
            100 as _,
            null_mut(),
            Some(dialog),
            0,
        ) == -1
        {
            MessageBoxW(
                null_mut(),
                w!("无法打开配置窗口。"),
                w!("Codex 配置助手"),
                MB_ICONERROR,
            );
        }
        GdiplusShutdown(token);
    }
}
