// Grok Bot desktop flows on Windows: the twin of grok-desktop.swift, on the shared driver
// (uia-driver.cs). The window is parked first; the flow never moves it or the foreground
// itself and never sends a key (channels.md §4.3). Chromium may report an aria role where
// the Mac tree uses a subrole — extra locators go in the profile's windows.locators.
//
//   send <title> <agentId> [steer]   (message text on stdin)
//   new <folder|->                   (first message on stdin)
//   send-now / settings              (no queue and no setting menus: fail, send nothing)
//   stop / answer
//   check / probe / inspect / warm / show-session   (shared driver)
//
// Compiled with src/server/native/uia-driver.cs. C# 5 / .NET Framework 4.
using System;
using System.Collections.Generic;
using System.IO;

namespace Frontdesk.Driver
{
    public static partial class Helper
    {
        static partial void DeclareFlow()
        {
            foreach (string c in new[] { "send", "settings", "new", "send-now", "stop", "answer" }) flowCommands.Add(c);
            sharedTaken.Add("show-session");
        }

        static Node Composer() { return Find("composer"); }
        static Node SendButton() { return Find("send"); }
        static Node StopButton() { return Find("stop"); }

        const string Unsupported = "Grok Bot 桌面版没有可改的模型、推理强度或权限菜单，这次没有发送";

        static string[] RefuseSettings()
        {
            string model, effort, mode;
            wanted.TryGetValue("model", out model);
            wanted.TryGetValue("effort", out effort);
            wanted.TryGetValue("mode", out mode);
            if (!string.IsNullOrEmpty(model) || !string.IsNullOrEmpty(effort) || !string.IsNullOrEmpty(mode))
                return new[] { "no_settings", Unsupported };
            return null;
        }

        static string[] OpenNewChat()
        {
            Node button = Find("newChat");
            if (button == null) return new[] { "no_new_page", "Grok Bot 侧栏里没有找到「New chat」" };
            Press(button);
            if (!Until(6, () => Composer() != null)) return new[] { "no_new_page", "没能在 Grok Bot 里打开新聊天" };
            return null;
        }

        // The document/web-area name is always "Grok Bot" (the app name), even when another
        // sidebar agent is open. Which agent is on screen is the chat pane / conversation heading.
        static string ConversationTitle()
        {
            Node pane = Find("chatPane");
            if (pane != null && !string.IsNullOrEmpty(pane.Name)) return pane.Name;
            Node heading = Find("conversationHeading");
            if (heading != null)
            {
                string shown = !string.IsNullOrEmpty(heading.Name) ? heading.Name : heading.FullDescription;
                if (!string.IsNullOrEmpty(shown)) return shown;
            }
            return "";
        }

        static bool SameAgent(string shown, string wanted)
        {
            if (string.IsNullOrEmpty(shown) || string.IsNullOrEmpty(wanted)) return false;
            if (shown == wanted) return true;
            // The pinned main bot's sidebar row is "Grok Bot, 主 Bot" / "Grok Bot, Main Bot". That comma
            // suffix is the only form a name may carry: a bare prefix is another agent ("Report" is not
            // "Report v2"), and sending on it would put the message into a different chat.
            if (shown.StartsWith(wanted + ", ", StringComparison.Ordinal)) return true;
            if (wanted.StartsWith(shown + ", ", StringComparison.Ordinal)) return true;
            return false;
        }

        static bool IsThisAgent(string wanted) { return SameAgent(ConversationTitle(), wanted); }

        static List<Node> AgentRows(string wanted)
        {
            List<Node> rows = FindAll("agentRow");
            List<Node> named = new List<Node>();
            foreach (Node row in rows)
            {
                string own = string.IsNullOrEmpty(row.Name) ? row.FullDescription : row.Name;
                if (SameAgent(own, wanted) || own == wanted || own.StartsWith(wanted + ", ", StringComparison.Ordinal)) named.Add(row);
            }
            return named;
        }

        static bool OpenAgent(string wanted, string id)
        {
            if (IsThisAgent(wanted)) return true;
            List<Node> rows = AgentRows(wanted);
            // One row answers to the name: press it. Several do: a press could open another chat, so only
            // the deep link (exact, by agent id) may settle which one is meant.
            if (rows.Count == 1)
            {
                Press(rows[0]);
                if (Until(4, () => IsThisAgent(wanted))) return true;
            }
            if (!string.IsNullOrEmpty(id) && Setting("sessionLink").Length > 0)
            {
                OpenLink(Setting("sessionLink"), new Dictionary<string, string> { { "id", id }, { "localId", id } });
                if (Until(4, () => IsThisAgent(wanted))) return true;
            }
            return false;
        }

        static partial void RunFlow()
        {
            string title = args.Count > 1 ? args[1] : "", localId = args.Count > 2 ? args[2] : "";
            bool steer = args.Count > 3 && args[3] == "steer";
            if (title.Length == 0) Fail("usage", "缺少会话标题");
            string text = command == "send" || command == "new" ? ReadInput() : "";
            if ((command == "send" || command == "new") && text.Length == 0) Fail("usage", "消息是空的");

            Begin(true);
            string previous = ConversationTitle();
            Action back = () =>
            {
                if (string.IsNullOrEmpty(previous) || IsThisAgent(previous)) return;
                OpenAgent(previous, "");
            };

            string[] blocked = RefuseSettings();
            if (command == "settings")
            {
                back();
                Fail("no_settings", blocked != null ? blocked[1] : Unsupported);
            }
            if (blocked != null) { back(); Fail(blocked[0], blocked[1]); }

            if (command == "new")
            {
                Action<string, string> giveUp = (code, message) => { Clear("composer"); title = ""; back(); Fail(code, message); };
                string[] failed = OpenNewChat();
                if (failed != null) { title = ""; back(); Fail(failed[0], failed[1]); }
                if (!Fill("composer", text, "send")) giveUp("fill_failed", "没能把消息填进 Grok Bot 的输入框");
                Node sendNew = SendButton();
                if (sendNew == null || !Press(sendNew)) giveUp("no_send", "Grok Bot 没有出现发送按钮");
                bool started = Until(10, () => Current().Length > 0 || StopButton() != null);
                title = "";
                back();
                Out(new Dictionary<string, object> { { "ok", true }, { "started", started }, { "restored", previous } });
            }

            if (command == "send-now")
            {
                back();
                Fail("no_queue", "Grok Bot 没有排队中的「立即发送」按钮");
            }

            if (!OpenAgent(title, localId)) { back(); Fail("not_found", "没能在 Grok Bot 里打开这个会话"); }

            switch (command)
            {
                case "send":
                    {
                        string draft = Composer() != null ? (Composer().Value ?? "") : "";
                        if (!Fill("composer", text, "send"))
                        {
                            if (Composer() != null) SetValue(Composer(), draft);
                            back();
                            Fail(OnScreen() ? "fill_failed" : "hidden", OnScreen() ? "没能把消息填进 Grok Bot 的输入框" : "Grok Bot 的窗口不在屏幕上，这次没能把消息交给它：把窗口放到看得见的地方再发");
                        }
                        Node send = SendButton();
                        if (send == null)
                        {
                            back();
                            Fail(steer ? "no_steer" : "no_send", steer ? "这一轮还在运行，Grok Bot 没有出现发送按钮，已改为排队" : "Grok Bot 没有出现发送按钮");
                        }
                        if (!Press(send))
                        {
                            if (Composer() != null) SetValue(Composer(), draft);
                            back();
                            Fail("no_send", "Grok Bot 没有出现发送按钮");
                        }
                        bool cleared = Until(5, () => SendButton() == null || StopButton() != null || Composer() == null || string.IsNullOrEmpty(Composer().Value));
                        if (cleared && !string.IsNullOrEmpty(draft) && Composer() != null) SetValue(Composer(), draft);
                        back();
                        Out(new Dictionary<string, object> { { "ok", true }, { "cleared", cleared }, { "restored", previous } });
                        break;
                    }
                case "stop":
                    {
                        Node stopButton = StopButton();
                        if (stopButton == null) { back(); Fail("not_running", "这个会话在 Grok Bot 里没有在运行"); }
                        if (!Press(stopButton)) { back(); Fail("not_stopped", "没能按下 Grok Bot 的停止按钮"); }
                        bool stopped = false;
                        for (int i = 0; i < 12; i++) { Wait(0.25); if (StopButton() == null) { stopped = true; break; } }
                        back();
                        if (!stopped) Fail("not_stopped", "按了停止，但 Grok Bot 还在运行");
                        Out(new Dictionary<string, object> { { "ok", true } });
                        break;
                    }
                case "answer":
                    {
                        if (args.Count < 4) { back(); Fail("usage", "缺少要回答的问题"); }
                        string[] error = AnswerCard(args[3], args.Count > 4 ? args[4] : null);
                        back();
                        if (error != null) Fail(error[0], error[1]);
                        Out(new Dictionary<string, object> { { "ok", true } });
                        break;
                    }
                default:
                    back();
                    Fail("usage", "未知命令");
                    break;
            }
        }
    }
}
