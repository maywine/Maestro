FROM golang:1.27.4-alpine AS builder
WORKDIR /build
COPY go.mod go.sum ./
RUN go mod download
COPY service ./service
RUN CGO_ENABLED=0 go build -trimpath -o /maestro ./service

FROM node:24-alpine AS runtime
RUN apk add --no-cache openssh-client
WORKDIR /app
COPY --from=builder /maestro /usr/local/bin/maestro
COPY src/core/input.mjs src/core/ssh.mjs src/core/codex.mjs src/core/agy.mjs src/core/rpc.mjs src/core/commands.mjs src/core/models.mjs ./src/core/
COPY src/service ./src/service
ENV MAESTRO_DATA=/data MAESTRO_HOST_CONFIG=/config/ssh_config
ENTRYPOINT ["/usr/local/bin/maestro"]
CMD ["serve"]
