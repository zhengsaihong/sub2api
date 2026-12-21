FROM node:24-alpine
RUN apk add --no-cache postgresql-client
WORKDIR /app
COPY *.mjs *.html *.css *.svg ./
USER node
EXPOSE 3210
CMD ["node", "server.mjs"]
