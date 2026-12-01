FROM --platform=$BUILDPLATFORM golang:1.27.4-alpine AS builder
WORKDIR /build
COPY go.mod go.sum ./
RUN go mod download
COPY package.json ./
COPY service ./service
ARG TARGETARCH
RUN VERSION=$(awk -F'"' '/"version":/{print $4;exit}' package.json) && CGO_ENABLED=0 GOOS=linux GOARCH="$TARGETARCH" go build -ldflags "-X main.serviceVersion=$VERSION" -trimpath -o /maestro ./service

FROM node:24-alpine AS runtime
LABEL org.opencontainers.image.source="https://github.com/maywine/Maestro"
RUN apk add --no-cache openssh-client
WORKDIR /app
COPY --from=builder /maestro /usr/local/bin/maestro
COPY package.json ./
COPY src/core ./src/core
COPY src/service ./src/service
ENV MAESTRO_DATA=/data MAESTRO_HOST_CONFIG=/config/ssh_config
ENTRYPOINT ["/usr/local/bin/maestro"]
CMD ["serve"]
