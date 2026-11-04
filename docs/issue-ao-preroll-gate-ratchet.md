# [Player] 长时间运行后点歌到出声延迟 1~2 秒:AO 预滚缓冲门槛跨曲目单调棘轮

## 现象

应用连续运行数小时(约 10 小时)后,手动点歌从点击到出声出现明显的 **1~2 秒**静默等待;刚启动时同一操作几乎即时出声。重启应用后恢复,随运行时长再次逐渐劣化。

## 影响范围

- 所有换曲路径:手动点歌、自动连播、失败重试、卡死恢复。
- 无缝播放(gapless)预解析本身不受影响——劣化发生在"预滚放行门槛":音频已就绪但被 hold,直到环形缓冲攒够目标量才放行第一声。

## 复现条件

1. 正常播放若干小时(期间发生过任意一次输出欠载 / 输出设备重启 / 系统睡眠唤醒 / 蓝牙设备切换);
2. 之后每次点歌均可复现 1~2s 延迟;
3. 重启进程立即恢复正常。

## 根因分析

原生引擎(native/echo-ffmpeg-player)在每次换曲后进入 preroll 缓冲态,`should_hold_for_buffering` 要求环形缓冲中已解码样本达到 `output_buffer_target_samples` 才放行输出:

```rust
// shared/ao_state.rs:121-127
let target_samples = metrics.target_samples.max(metrics.requested_samples).max(1);
if metrics.queued_samples < target_samples {
    return AoBufferingDecision { hold: true, ... };
}
```

该目标值存在三个**只增不减**的抬升入口:

| 抬升入口 | 位置 | 触发场景 |
|---|---|---|
| `observe_output_request` | shared.rs:702-709 | 每次 AO 回调(请求量 = 设备回调大小) |
| `register_output_device_buffer` | shared.rs:711-721 | 每次输出流重建(按整个设备缓冲抬升;蓝牙设备可达数百 ms) |
| `enter_output_underrun` | shared.rs:675-687 | 任意一次欠载,一次性抬升到"饥饿窗口内累计需求总量" |

```rust
// shared.rs:723-733 —— fetch_max 单调递增
fn raise_output_buffer_target(&self, required_samples: usize) {
    let target = self
        .configured_output_buffer_samples
        .max(required_samples.min(self.output_ring_capacity));
    let previous = self
        .output_buffer_target_samples
        .fetch_max(target, Ordering::AcqRel);   // ← 只有 max,没有任何复位路径
    ...
}
```

而每曲加载/DSP 变更都会走的管线重置函数 `reset_decode_pipeline`(shared.rs:813-843)与 `reset_filter_for_dsp_change`(shared.rs:845-862)**复位了队列、代数、EOF 标志与 underrun 计数,唯独不复位以下三个状态**:

- `output_buffer_target_samples`(出声门槛)
- `max_output_request_samples`(统计用最大回调记录)
- `output_demand_since_producer_progress`(饥饿需求累计)

且默认配置 `gapless_audio = Weak`(config.rs:184,217)时,连续加载分支在整个应用生命周期内**复用同一个 SharedAudio 实例**(lib.rs:1138,1198),棘轮值因此终身保持。

### 为什么恰好是 1~2 秒

环形缓冲容量 = configured 与 `AO_RING_HEADROOM_SECS = 2.0` 的较大值(shared.rs:28,113-117)。长时间运行中,一次足够长的饥饿事件(睡眠唤醒、CPU 卡顿、网络停顿导致 hold 期间回调持续空转并累计需求,pop_into 第一行无条件 fetch_add,shared.rs:578-580)即可把门槛顶到接近环上限并永久保持。此后每首新歌都要先解码填满约 2 秒音频才能出第一声。

### 与"刚启动不慢"的自洽性

初值 = `configured_output_buffer_samples`(audioBufferSecs=0.02 时约 50ms),所以冷启动点歌几乎无感。生产日志实测也支持该结论:7 天长会话中 gapless 预解析(网络+解码+装载)耗时均值稳定在 0.4~1.1s、无增长趋势——变慢的不是加载链路,而是加载完成后的"放行门槛"。

## 验证方法

诊断面板已有数据通道:`aoStateChange` 事件携带 `target_secs`(渲染层缓存在 `state.playbackDiagnostics.ao.targetSecs`)。对比刚启动与长时间运行后的采样:

- 刚启动:target_secs ≈ 0.05
- 劣化后:target_secs → 1~2(即环上限)

## 修复方案

1. **shared.rs**:新增 `reset_output_buffer_target_ratchet()`,把三个状态复位为配置值/零;在 `reset_decode_pipeline` 与 `reset_filter_for_dsp_change` 中调用。
   - 安全性:pop_into 在 hold 判定**之前**先执行 observe_output_request(shared.rs:578-580 → 602-607),因此持久保留才有意义的部分——设备回调地板值——会在新管线的第一个输出回调自动重建,无需跨曲目保留。
2. **shared/tests.rs**:原 `decode_resume_keeps_observed_callback_target` 断言的正是本缺陷语义,改写为 `decode_resume_resets_ratcheted_output_target_to_configured`;新增回归测试 `track_switch_clears_starvation_burst_from_preroll_gate`,模拟"饥饿把门槛顶到环上限 → 换曲复位 → 回到配置值"。
3. **output/cpal_shared.rs**(顺带修复,否则 Windows 上 cargo test 无法编译):该文件的测试模块引用了 `#[cfg(not(target_os = "windows"))]` 门控的 cpal 类型与函数却未加同样门控,导致测试构建在 Windows 上报 46 个编译错误(上游从未在 Windows 跑过单元测试)。已为相关测试补上与被测代码一致的平台门控。

## 回归风险

- 单次欠载后的恢复垫高行为**在同一曲目内完整保留**(未改动 raise 逻辑本身);
- DSP 变更触发的重置同样受益;`repeated_preroll_callbacks_do_not_count_as_underruns` 等既有测试语义不受影响;
- 极端场景下若设备回调异常巨大,首个回调仍会把门槛重新抬到该值,行为与冷启动一致。

## 环境

- echo-music 2.3.1-beta.16 / Electron 43 / native echo-ffmpeg-player(Windows x64,WASAPI shared,gapless=weak,audioBufferSecs=0.02)
- 生产日志佐证:连续 7 天会话(nativeSeq 累计 359 首),其间 WASAPI 输出线程注册 48 次(含 DefaultRouteChanged 设备切换恢复 ×3)、欠载计数器多次触发。
