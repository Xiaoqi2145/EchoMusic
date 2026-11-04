# v2.3.1-beta.16 Prerelease 测试反馈

> 环境:Windows 11 x64 / WASAPI shared / 连续运行 12.7 小时(2026-08-25 20:57 → 08-26 09:40+,播放约 53+ 首)
>
> **结论:此前报告的「长时间运行后点歌到出声延迟 1~2 秒」已修复 ✅ —— 12 小时测试没有再遇到持续累加。**

---

## 一、主因修复验证(通过)

**症状回顾**:旧版连续运行数小时后,点歌到出声需等待 1~2 秒且随时间加剧;重启即恢复。根因为 AO 预滚缓冲门槛(`output_buffer_target_samples`)跨曲目单调棘轮——任意一次欠载或输出设备重启都会把它抬向环容量上限(2s)且永不回落,此后每首新歌都要先静默填满数秒音频才出声。

本次 Prerelease 在 `reset_output_buffering_state()` 中接入 `reset_adaptive_output_buffer_target()`,并单独跟踪设备地板值(`output_device_buffer_samples`),降档用 CAS 避免覆盖并发抬升——方案比单纯复位更完善。

**12.7 小时会话实测证据**(info 级日志统计):

| 指标 | 结果 | 判读 |
|---|---|---|
| `buffering`(pre-roll hold)状态 | 仅启动阶段出现 4 次,其后 12 小时 **零次** | 棘轮不再累积的最直接证据 |
| `load-complete → play` 最终启动步 | 全程 1~72ms 平坦,无增长趋势 | 快速连点时 188~322ms、隔夜暂停后首播 95ms,均为输出线程冷启动的正常开销 |
| gapless 预解析耗时 | avg 658ms / max 1.9s,session 内无上升 | 旧版故障会话后期曾出现 19.7s 极值 |
| 错误 / stall recovery / 兜底换源 | 全部为零 | 干净 |
| 音频设备切换 | 6 次 DefaultRouteChanged + 2 次设备不可用,**全部自动恢复** | 恢复路径健康 |
| 警告 | 共 19 条,均为良性(11 条流尾 FFmpeg 截断 + 8 条上述设备恢复) | 恒定频率,非累积 |

感谢定位与修复,实测效果确切。

---

## 二、顺带发现的小问题(均低优先级,不影响日常使用)

### 1. packet-cache-stats 诊断数据管道:以解码帧率推送,但当前无任何消费者

- `decode_worker_loop` 在循环头与每个解码帧各调用一次 `publish_packet_cache_stats`(约 40~90 次/秒);
- `update_packet_cache_stats` 仅做「值相等」去重,播放中 forward_bytes 每帧都在变,去重实际无效;
- 经 dispatcher **无界 channel** → `webContents.send` 推送到渲染器写入 `playbackDiagnostics`;但当前构建中 views/plugins 对 `playbackDiagnostics` / `packetCacheStats` 为 **0 引用**,数据无人读取。

实际影响很小(单事件微秒级,用户不可感知),定位为**清理建议**而非缺陷。可选方向:

1. 按需订阅:打开诊断面板时再开启推送;
2. 或直接移除该死管道;
3. 若保留推送:源侧 ≥250ms 时间节流(EOF/seek/error 等迁移点仍立即发布)+ dispatcher 改有界 channel。

### 2. Windows 下 `cargo test` 无法编译

`output/cpal_shared.rs` 的测试模块引用了 `#[cfg(not(target_os = "windows"))]` 门控的 `CpalOutputErrorAction` / `classify_cpal_output_error` 及若干 cpal 类型,但测试函数本身没有平台门控,导致 `cargo test --lib` 在 Windows 上报 46 个编译错误(CI 只跑 napi build,故未暴露)。涉及 7 个测试函数,补同款门控即可;修复后 Windows 可正常运行全部单元测试(本机 MSVC target 实测 51 passed / 0 failed)。

### 3. 渲染层三处无界增长(长会话内存 / GC 卫生)

| 位置 | 问题 | 建议 |
|---|---|---|
| `stores/lyric.ts` `candidateDetailMap` / `candidatePreviewMap` | 自动播放链路每首歌写入完整歌词详情 + 逐字解析对象(深响应式大对象),仅手动歌词弹窗流程清空 → 数百首后常驻数十至上百 MB | 复用 `lyricResultCache` 的 32 条 LRU 模式(项目已有 `setWithLimit` 工具) |
| `stores/playlist/personalFmActions.ts` FM 消费流程 | 播过的歌永久留在队列头部,队列只增不减 → 切歌多处 O(n) 扫描基线随会话上涨 | 滚动裁剪当前曲目之前的已播历史,并同步持久化删除 |
| `services/cloudAudioIndex.ts` | 云盘索引刷新一旦失败,之后每次音源解析都会重新全量分页拉取云盘列表(挂在点歌热路径上) | 失败后退避 TTL(如 60s),期间按无云盘匹配走曲库 |

---

## 三、复测建议

- 长挂机场景重点观察诊断面板 `aoStateChange.target_secs`:修复后应稳定在 ≈configured+设备地板值,不再爬向环上限;
- 若开启歌词较多 + 私人 FM 长时间收听,可留意渲染进程内存是否缓慢上涨(对应问题 3)。

---

## 四、同步上游后的落地情况(2.3.3-beta.1)

基线 `6529af55`(`2.3.2-beta.7`) 已同步到上游 `233994e1`(`2.3.3-beta.1`)。此前上游把原生 crate
`native/echo-ffmpeg-player` 重命名为 `native/echo-audio-player` 并重写了过渡/混音链路,
因此本反馈中的修复按"上游是否已含"重新处置:

| 本反馈条目 | 上游状态 | 处置 |
|---|---|---|
| 主因:AO 预滚门槛棘轮 | **上游已修**(且更完善:改用 `reset_adaptive_output_buffer_target` + 独立 `output_device_buffer_samples` 设备地板值,CAS 降档避免覆盖并发抬升) | 本地旧实现丢弃,采用上游方案 |
| 问题 1:packet-cache-stats 逐帧推送 | 上游**未修**(仍是循环头 + 每个解码帧发布) | 已移植到 `echo-audio-player/src/decoder.rs`,源侧 250ms 节流;EOF/错误/seek/过渡交接等迁移点保持立即发布 |
| 问题 2:Windows `cargo test` 无法编译 | 上游**未修**(新路径 `echo-audio-player/src/output/cpal_shared.rs` 同样缺门控) | 已移植,7 个测试补齐 `#[cfg(not(target_os = "windows"))]` |
| 问题 3a:`lyric.ts` 候选缓存无界 | **上游已修**(模块级 `Map`、128 条上限,并移出 Pinia 深响应式状态) | 本地 32 条对象缓存实现丢弃,采用上游方案 |
| 问题 3b:`personalFmActions.ts` FM 队列无界 | 上游**未修**(队列仍只增不减) | 已按上游新语义重新适配:仅裁剪当前曲目之前的已播历史,上限 120 条,并同步持久化删除;新增 2 条回归测试 |
| 问题 3c:`cloudAudioIndex.ts` 失败无退避 | 上游**未修** | 已移植 60s 失败退避 |

**注意**:问题 1 中"渲染层对 `packetCacheStats` / `playbackDiagnostics` 为 0 引用"的判断在上游已**失效**——
`stores/player.ts` 现在会把 `packet-cache-stats` 写入 `playbackDiagnostics.packetCache`,
而 `playbackDiagnostics.graph` 被 `EffectPopover.vue` / `SpatialAudioSettingsSection.vue` 大量消费。
节流只是降低推送频率,保留数据通道,不影响这些消费者;若后续要彻底移除该管道,需另行确认 `packetCache` 的用途。
