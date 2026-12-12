# 拾念 Notidea

**还没想好，也值得记下。**

拾念是一个开源的桌面笔记本。你可以记下一段散步时听到的声音，几周后再回来，看看它有没有变成一篇文章。支持 Windows 和 macOS。

![拾念桌面与拾念对话，使用示例笔记](design/notidea/interface-preview.png)

## 把今天的想法留下来

- 按 `Ctrl + Enter` 保存。文字、图片、视频和音频可以放在同一张卡片里。
- 用 `#写作/素材` 整理标签，用 `@` 引用另一篇笔记。批注可以写后续进展，写上 `@下周一上午九点` 就能设提醒。
- 在「拾念日历」点击某一天，或点「随手翻翻」随机读几条旧笔记。「往年此日」能找回往年同一天写下的内容。
- 点「分享念卡」，在本机生成一张可以保存的图片。

## 和写过的自己聊聊

打开右下角的「拾念对话」，试试问一句“我最近提过哪些想写的选题？”

「今日拾零」「一周脉络」「本月剪影」「年度长卷」按时间整理笔记。「偶然串联」随机取最多五条记录，寻找可能的联系。

![AI 寻迹的六个主题与时间、标签筛选](design/notidea/menu-preview.png)

在「AI 寻迹」选好时间和标签，再选择一个主题。比如用「想法转折点」对照前后两次的说法，用「待续清单」找出写过计划却还没记录进展的事。点击结果中的编号可以核对原文，也可以继续追问。

## 下载与使用

- **Windows**　[下载最新版本](https://github.com/Nitgomare/Notidea/releases/latest)。使用 `install-notidea.exe` 安装，或解压完整包后运行 `start-desktop.cmd`。已有用户可以在设置中检查更新。
- **macOS**　在 [发布列表](https://github.com/Nitgomare/Notidea/releases) 找到对应版本的 macOS 发布页，按芯片选择 arm64 或 x64 的 DMG。应用采用临时签名，未经 Apple 公证，首次打开时可能被系统拦截。详见 [Mac 说明](tools/README-macos.md)。

## 数据与隐私

笔记和附件保存在本机。日常记录、搜索和浏览无需配置模型。AI 功能需要自备兼容 OpenAI 接口的模型服务，使用时会向该服务发送相应的笔记内容或草稿。检查更新和下载安装包也需要联网。

导出的 JSON 包含笔记、批注、提醒、标签、AI 记录和附件索引。备份时请先退出拾念，再复制整个数据目录，包括存放附件原件的 `files` 文件夹。请妥善保管含 API Key 的配置文件。

## 常用快捷键

| 快捷键 | 操作 |
| --- | --- |
| `Ctrl + Enter` | 保存笔记 |
| `Ctrl + K` | 搜索 |
| `Ctrl + Shift + N` | 聚焦记录输入框 |
| `Esc` | 关闭当前浮层或取消操作 |

## 本地开发

使用支持 `node:sqlite` 的 Node.js 22.13+（推荐 Node.js 24 LTS）。

```sh
npm install
npm start
```

仅启动网页服务：`node server.js`，打开 `http://127.0.0.1:7777`。

## 开源与致谢

采用 [MIT License](LICENSE)。欢迎提交 [Issue](https://github.com/Nitgomare/Notidea/issues) 或改进建议。

感谢 [AkaRhenium](https://github.com/AkaRhenium) 的界面与交互反馈，以及所有参与改进的人。
