# 批量单实例运行时发布与回滚

## 升级与回滚

先等待资源作业结束并备份工作区，运行 `pnpm provider:build`，将输出 mirror 以只读方式挂载，重建 API 与 worker 镜像。运行时必须通过固定 ZIP 摘要验证。已有已识别的 Alibaba Cloud 约束仅更新到精确的定制版本，再由正常 `init -upgrade` 更新 lock；不删除 state、不重标官方 ZIP、不使用生产 `dev_overrides`。

回滚同时使用保留的旧应用镜像与官方 provider mirror，并在无在途任务时操作。不能只把新模块的 mirror 换回官方 ZIP，因为新模块精确要求定制版本。
