# tarscase 开发约定

编写、修改或审查代码时，参考个人技能 `ub-mode`。修改范围、测试方式及提交和推送授权以用户当前要求和本仓库约定为准。

## 功能范围

只开发 Lody、Orca 或 t3code 至少一方已经交付的功能，以对应的上游实现为依据。

核心功能是：任务对话与隔离工作树、Git 流程、多机器、多任务并行。当前版本先把核心功能做稳定，底层实现优先移植上游已验证的框架，界面保持好看简洁；其余功能排在核心功能稳定之后。

同一操作优先沿用 Lody 的步骤。按钮和字段已表达清楚时，可省去重复说明，以及只为再次确认同一选择而增加的勾选或弹窗。

## 源码参考顺序

1. **主要参考 Lody**。设计或调整功能时，先阅读 Lody 中对应的实现和测试。[LodyAI/Lody](https://github.com/LodyAI/Lody)
   新功能优先从 Lody 已交付的能力中挑选，重点是多机器开发和 Git。符合本项目需要的，直接采用已验证的交互和实现，适配现有客户端与设备目录。
2. **其次参考 Orca**。Lody 未覆盖某项功能，或需要补充实现细节、比较不同做法时，再查阅 Orca 的对应模块。[stablyai/orca](https://github.com/stablyai/orca)
3. **再次参考 t3code**，主要借鉴界面。Lody 和 Orca 都未覆盖，或界面需要做得更好看、更简洁时，查阅 t3code 的对应组件。[pingdotgg/t3code](https://github.com/pingdotgg/t3code)

右侧 Git 面板以 Orca 的变更分组、暂存操作和提交历史为参考。[Orca 源码](https://github.com/stablyai/orca/tree/33751fd037a7df75974c99f4668d27ea51c11bdc/src/renderer/src/components/right-sidebar/source-control)

多机器以 Lody 的设备身份、所属用户和在线状态为参考，同账号的远端项目和对话按设备分组。[Lody 机器登记](https://github.com/LodyAI/Lody/blob/2977bb6d533c21e6431b28637e8751539db9af9d/apps/cli/src/lib/message-handler.ts)

iOS 客户端采用 Innei 发起的 `lody-ios` 原生方案。聊天界面和导航优先复用其 Swift/UIKit 实现，设备、会话与审批接入 tarscase 的设备目录，Agent 和 Git 继续在所选电脑上运行。复用上游源码时遵循 AGPL-3.0-only，并保留第三方组件的许可声明。[原生客户端架构](https://github.com/LodyAI/lody-ios/blob/81dc325ff105ae7ded322fe86e6b4fa67e865557/README.md#architecture) · [上游许可](https://github.com/LodyAI/lody-ios/blob/81dc325ff105ae7ded322fe86e6b4fa67e865557/LICENSE)

## 视觉设计参考

tarscase 的名字来自电影《星际穿越》中的两台智能机器人 TARS 和 CASE。设计界面、应用图标和品牌图形时，可参考它们的分段矩形结构、金属表面和不同姿态。
