# OpenTofu 升级与回滚

升级当前运行容器前，应通过平台确认无在途资源任务，备份 OpenTofu 工作区状态卷，并保留旧 API/worker 镜像。回滚遵循 [官方升级指南](https://opentofu.org/docs/intro/upgrading/)：备份当前状态、切回旧镜像，执行 init 和 plan，先确认无意外资源变更。不要直接拿旧状态覆盖已发生新资源操作的状态。
