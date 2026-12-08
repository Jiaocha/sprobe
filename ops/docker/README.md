# Docker 容器化部署说明

构建静态 musl 镜像并启动（必须挂载宿主机指标路径）：

```bash
docker build -f ops/docker/Dockerfile -t sprobe:latest .

docker run -d \
  --name sprobe \
  --restart always \
  --net host \
  --pid host \
  -v /:/rootfs:ro \
  -v /etc/sprobe/sprobe.toml:/etc/sprobe/sprobe.toml:ro \
  -v /var/lib/sprobe/wal:/var/lib/sprobe/wal:rw \
  -e SPROBE_TOKEN="your-secret-token" \
  sprobe:latest
```

> 说明：`--net host` 用于采集宿主机真实物理网卡速率；`--pid host` 用于采集宿主机进程清单；请仅挂载只读根文件系统或 `/proc`、`/sys`。
