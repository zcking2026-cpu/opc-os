FROM python:3.11-alpine
RUN apk add --no-cache ffmpeg
WORKDIR /work
