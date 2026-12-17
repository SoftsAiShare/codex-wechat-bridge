using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Web.Script.Serialization;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("Codex 微信桥接托盘")]
[assembly: System.Reflection.AssemblyProduct("Codex WeChat Bridge")]

// Keep the native popup, focus handling, accessibility names and keyboard navigation.
// Only the artwork and spacing are custom. High contrast uses the system renderer.
internal sealed class BridgeMenu : ContextMenuStrip {
    readonly float scale;
    readonly Font titleFont, labelFont, smallFont;
    readonly MenuArt art;
    string title, state, detail;
    Icon icon;
    string tone;
    bool dark;
    int Px(float v) { return (int)Math.Round(v * scale); }

    public BridgeMenu() {
        using (var g = CreateGraphics()) scale = g.DpiX / 96f;
        labelFont = new Font("Microsoft YaHei UI", Px(13), FontStyle.Regular, GraphicsUnit.Pixel);
        titleFont = new Font(labelFont.FontFamily, Px(13), FontStyle.Bold, GraphicsUnit.Pixel);
        smallFont = new Font(labelFont.FontFamily, Px(12), FontStyle.Regular, GraphicsUnit.Pixel);
        Font = labelFont;
        art = new MenuArt(this);
        ShowImageMargin = ShowCheckMargin = false;
        ShowItemToolTips = true;
        DropShadowEnabled = true;
    }

    public void UpdateStatus(string name, string status, string info, Icon image, string color) {
        bool resized = title != name || state != status || detail != info;
        title = name;
        state = status;
        detail = info;
        icon = image;
        tone = color;
        Items[0].Text = status + " · " + info;
        Items[0].AccessibleName = name + " · " + Items[0].Text;
        // NotifyIcon uses the previous bounds to place the menu above the taskbar.
        if (resized && !Visible) Prepare(IsDark(), SystemInformation.HighContrast);
        Invalidate();
    }

    static bool IsDark() {
        try {
            return Object.Equals(0, Microsoft.Win32.Registry.GetValue(
                @"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
                "AppsUseLightTheme", 1));
        } catch (System.Security.SecurityException) { return false; }
          catch (UnauthorizedAccessException) { return false; }
          catch (IOException) { return false; }
    }

    protected override void OnOpening(System.ComponentModel.CancelEventArgs e) {
        Prepare(IsDark(), SystemInformation.HighContrast);
        base.OnOpening(e);
    }

    internal void Prepare(bool darkMode, bool contrast) {
        dark = darkMode;
        SuspendLayout();
        try {
            if (contrast) {
                RenderMode = ToolStripRenderMode.System;
                BackColor = SystemColors.Menu;
                ForeColor = SystemColors.MenuText;
            } else {
                Renderer = art;
                BackColor = Pick(0xFFFFFF, 0x202426);
                ForeColor = Pick(0x1D2925, 0xF0F4F2);
            }
            Padding = new Padding(Px(4));
            // Keep the two header lines readable even with longer status translations.
            int width = Math.Max(Px(232), Px(72) + Measure(title,titleFont) + Measure(state,smallFont));
            width = Math.Max(width, Px(52) + Measure(detail,smallFont));
            if (contrast) width = Math.Max(width, Measure(Items[0].Text,labelFont) + Px(34));
            foreach (ToolStripItem item in Items) {
                item.AutoSize = false;
                item.Margin = Padding.Empty;
                int height = item is ToolStripSeparator ? 7 : item == Items[0] && !contrast ? 46 : 28;
                item.Size = new Size(width, Px(height));
            }
            AutoSize = false;
            int total = Px(7);
            foreach (ToolStripItem item in Items) total += item.Height;
            Size = new Size(width, total);
        } finally { ResumeLayout(true); }
        using (var shape = Rounded(new RectangleF(0, 0, Width, Height), Px(7)))
            Region = contrast ? null : new Region(shape);
    }

    Color Pick(int light, int night) {
        return Color.FromArgb(unchecked((int)0xff000000) | (dark ? night : light));
    }
    static GraphicsPath Rounded(RectangleF b, float radius) {
        float d = 2 * radius;
        var path = new GraphicsPath();
        path.AddArc(b.Left, b.Top, d, d, 180, 90);
        path.AddArc(b.Right-d, b.Top, d, d, 270, 90);
        path.AddArc(b.Right-d, b.Bottom-d, d, d, 0, 90);
        path.AddArc(b.Left, b.Bottom-d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }

    sealed class MenuArt : ToolStripRenderer {
        readonly BridgeMenu m;
        public MenuArt(BridgeMenu menu) { m = menu; }
        protected override void OnRenderToolStripBackground(ToolStripRenderEventArgs e) {
            e.Graphics.Clear(m.BackColor);
        }
        protected override void OnRenderToolStripBorder(ToolStripRenderEventArgs e) {
            e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
            using (var edge = new Pen(m.Pick(0xD7DEDB, 0x42484A)))
            using (var path = Rounded(new RectangleF(0,0,m.Width-1,m.Height-1),m.Px(7)))
                e.Graphics.DrawPath(edge,path);
        }
        protected override void OnRenderSeparator(ToolStripSeparatorRenderEventArgs e) {
            int mid = e.Item.Height/2;
            using (var line = new Pen(m.Pick(0xE7ECE9,0x373D3F)))
                e.Graphics.DrawLine(line,m.Px(9),mid,e.Item.Width-m.Px(9),mid);
        }
        protected override void OnRenderItemText(ToolStripItemTextRenderEventArgs e) { }
        protected override void OnRenderMenuItemBackground(ToolStripItemRenderEventArgs e) {
            Graphics g = e.Graphics;
            g.SmoothingMode = SmoothingMode.AntiAlias;
            if (e.Item == m.Items[0]) m.DrawHeader(g,e.Item.Size);
            else m.DrawAction(g,e.Item);
        }
    }

    const TextFormatFlags TextFlags = TextFormatFlags.SingleLine | TextFormatFlags.VerticalCenter |
        TextFormatFlags.NoPrefix | TextFormatFlags.NoPadding | TextFormatFlags.EndEllipsis;
    int Measure(string text, Font font) {
        using (var g = CreateGraphics())
            return TextRenderer.MeasureText(g, text, font, new Size(Int32.MaxValue, Int32.MaxValue),
                TextFormatFlags.NoPadding | TextFormatFlags.SingleLine | TextFormatFlags.NoPrefix).Width;
    }
    void DrawHeader(Graphics g, Size size) {
        int w = size.Width, h = size.Height;
        int left = Px(42), right = w - Px(11);
        int statusWidth = TextRenderer.MeasureText(g, state, smallFont, new Size(Int32.MaxValue, Int32.MaxValue),
            TextFlags & ~TextFormatFlags.EndEllipsis).Width;
        int x = right - statusWidth;
        Color accent = tone == "green" ? Pick(0x08754C,0x71E6B2) :
            tone == "amber" ? Pick(0x955207,0xFFCB79) : Pick(0x53605D,0xCBD2D2);
        using (var image = icon.ToBitmap()) {
            g.InterpolationMode = InterpolationMode.HighQualityBicubic;
            g.DrawImage(image,new Rectangle(Px(10),(h-Px(25))/2,Px(25),Px(25)));
        }
        int row = Px(18), y = h/2 - row;
        TextRenderer.DrawText(g,title,titleFont,new Rectangle(left,y,x-left-Px(16),row),ForeColor,TextFlags);
        TextRenderer.DrawText(g,detail,smallFont,new Rectangle(left,h/2,right-left,row),Pick(0x64716C,0xB7C3BE),TextFlags);
        using (var fill = new SolidBrush(accent)) g.FillEllipse(fill,x-Px(10),y+(row-Px(5))/2,Px(5),Px(5));
        TextRenderer.DrawText(g,state,smallFont,new Rectangle(x,y,statusWidth,row),accent,TextFlags);
    }

    void DrawAction(Graphics g, ToolStripItem item) {
        string action = item.Name;
        bool hover = item.Selected && item.Enabled, exit = action == "exit";
        int w = item.Width, h = item.Height;
        if (hover) {
            Color bg = exit ? Pick(0xFFF0EE,0x4A2D30) : Pick(0xE6F6EF,0x1B4237);
            using (var path = Rounded(new RectangleF(Px(4),0,w-Px(8),h-1),Px(4)))
            using (var fill = new SolidBrush(bg)) g.FillPath(fill,path);
        }
        Color ink = !item.Enabled ? Pick(0xA4AEAA,0x737F7B) :
            exit ? Pick(0xAC4347,0xFF999C) :
            hover ? Pick(0x086F49,0x84EDC3) : ForeColor;
        Color glyph = !item.Enabled || hover || exit ? ink :
            action == "open" ? Pick(0x08865A,0x70DDB0) : Pick(0x52665D,0xB7C8BF);
        DrawGlyph(g,action,glyph,Px(14),h);
        TextRenderer.DrawText(g,item.Text,labelFont,new Rectangle(Px(39),0,w-Px(71),h),ink,TextFlags);
        if (action == "open" || action == "tasks")
            DrawGlyph(g,"link",hover ? ink : Pick(0x92A39A,0x92A59D),w-Px(29),h);
    }

    void DrawGlyph(Graphics g, string action, Color color, int x, int height) {
        var saved = g.Save();
        float unit = 0.8f * scale;
        g.TranslateTransform(x,(height-20*unit)/2f);
        g.ScaleTransform(unit,unit);
        using (var pen = new Pen(color,1.6f)) {
            pen.StartCap = pen.EndCap = LineCap.Round;
            pen.LineJoin = LineJoin.Round;
            switch (action) {
                case "open":
                    using (var frame = Rounded(new RectangleF(2,3,16,14),2)) g.DrawPath(pen,frame);
                    g.DrawLine(pen,2,7,18,7); g.DrawLine(pen,8,7,8,17);
                    break;
                case "tasks":
                    using (var frame = Rounded(new RectangleF(2,4,16,14),2)) g.DrawPath(pen,frame);
                    g.DrawLine(pen,2,8,18,8); g.DrawLine(pen,6,2,6,6); g.DrawLine(pen,14,2,14,6);
                    g.DrawLines(pen,new Point[]{new Point(7,13),new Point(9,15),new Point(13,11)});
                    break;
                case "start":
                    g.DrawPolygon(pen,new Point[]{new Point(5,3),new Point(16,10),new Point(5,17)});
                    break;
                case "restart":
                    g.DrawArc(pen,3,3,14,14,-39,308);
                    g.DrawLines(pen,new Point[]{new Point(12,6),new Point(16,6),new Point(16,2)});
                    break;
                case "stop":
                    using (var frame = Rounded(new RectangleF(4,4,12,12),2)) g.DrawPath(pen,frame);
                    break;
                case "exit":
                    g.DrawArc(pen,3,3,14,14,-52,284); g.DrawLine(pen,10,1,10,9);
                    break;
                case "link":
                    pen.Width = 1.3f;
                    g.DrawLine(pen,6,14,14,6); g.DrawLine(pen,7,6,14,6); g.DrawLine(pen,14,6,14,13);
                    break;
            }
        }
        g.Restore(saved);
    }

    protected override void Dispose(bool disposing) {
        base.Dispose(disposing);
        if (disposing) { titleFont.Dispose(); smallFont.Dispose(); labelFont.Dispose(); }
    }
}

internal sealed class BridgeTray : ApplicationContext {
    [DllImport("user32.dll")] static extern bool DestroyIcon(IntPtr handle);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    string Title = "Codex 微信桥接";
    readonly Control dispatcher = new Control();
    readonly BridgeMenu menu = new BridgeMenu();
    readonly NotifyIcon tray = new NotifyIcon();
    readonly ToolStripMenuItem open, tasks, start, stop, restart, quit;
    readonly Icon online = DrawIcon(Color.FromArgb(19, 146, 91));
    readonly Icon idle = DrawIcon(Color.FromArgb(103, 116, 126));
    readonly Icon waiting = DrawIcon(Color.FromArgb(213, 132, 21));
    readonly StreamWriter output = new StreamWriter(Console.OpenStandardOutput(), Encoding.ASCII) { AutoFlush = true };

    internal static Icon DrawIcon(Color background) {
        using (var image = new Bitmap(64, 64))
        using (var g = Graphics.FromImage(image))
        using (var fill = new SolidBrush(background))
        using (var pen = new Pen(Color.White, 5)) {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.FillEllipse(fill, 1, 1, 62, 62);
            g.FillEllipse(Brushes.White, 10, 13, 44, 35);
            g.FillPolygon(Brushes.White, new Point[] { new Point(19,38), new Point(17,53), new Point(34,42) });
            pen.Color = background;
            pen.StartCap = pen.EndCap = LineCap.Round;
            pen.LineJoin = LineJoin.Round;
            g.DrawLines(pen, new Point[] { new Point(22,24), new Point(29,31), new Point(22,37) });
            g.DrawLine(pen, 35, 37, 42, 37);
            IntPtr handle = image.GetHicon();
            try { using (var icon = Icon.FromHandle(handle)) return (Icon)icon.Clone(); }
            finally { DestroyIcon(handle); }
        }
    }

    ToolStripMenuItem Add(string label, string command) {
        var item = new ToolStripMenuItem(label) { Name = command };
        item.Click += delegate { Send(command); };
        menu.Items.Add(item);
        return item;
    }

    BridgeTray() {
        dispatcher.CreateControl();
        menu.Items.Add(new ToolStripMenuItem("正在读取状态") { Enabled = false });
        menu.Items.Add(new ToolStripSeparator());
        open = Add("打开管理界面", "open");
        tasks = Add("定时任务", "tasks");
        menu.Items.Add(new ToolStripSeparator());
        start = Add("启动桥接", "start");
        restart = Add("重启桥接", "restart");
        stop = Add("停止桥接", "stop");
        menu.Items.Add(new ToolStripSeparator());
        quit = Add("退出程序", "exit");
        quit.ToolTipText = "停止微信桥接和本机管理服务，保留配对与会话";
        menu.Opening += delegate { Send("refresh"); };
        tray.ContextMenuStrip = menu;
        tray.MouseDoubleClick += delegate(object sender, MouseEventArgs e) {
            if (e.Button == MouseButtons.Left) Send("open");
        };
        Display(idle, "正在读取状态", "双击打开管理界面", false, false, false);
        tray.Visible = true;
        ThreadPool.QueueUserWorkItem(ReadInput);
        Send("ready");
    }

    void Send(string action) {
        try { output.WriteLine(action); }
        catch (IOException) { ExitThread(); }
    }

    void ReadInput(object unused) {
        // The dashboard owns this pipe. EOF also removes the icon after a dashboard crash.
        try {
            using (var reader = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8)) {
                string line;
                while ((line = reader.ReadLine()) != null)
                    dispatcher.BeginInvoke(new Action<string>(Receive), line);
            }
        } catch (IOException) {
        } catch (InvalidOperationException) { return; }
        try { dispatcher.BeginInvoke(new Action(ExitThread)); }
        catch (InvalidOperationException) { }
    }

    void Display(Icon icon, string state, string detail, bool canStart, bool canStop, bool canExit) {
        if (tray.Icon != icon) tray.Icon = icon;
        string text = Title + " · " + state + "\n" + detail;
        if (text.Length > 63) text = text.Substring(0, 63);
        if (tray.Text != text) tray.Text = text;
        menu.UpdateStatus(Title, state, detail, icon, icon == online ? "green" : icon == waiting ? "amber" : "grey");
        start.Enabled = canStart;
        stop.Enabled = restart.Enabled = canStop;
        quit.Enabled = canExit;
    }

    void Receive(string line) {
        var ui = new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(line);
        Title = (string)ui["title"];
        open.Text = (string)ui["open"];
        tasks.Text = (string)ui["tasks"];
        start.Text = (string)ui["start"];
        stop.Text = (string)ui["stop"];
        restart.Text = (string)ui["restart"];
        quit.Text = (string)ui["exit"];
        quit.ToolTipText = (string)ui["hint"];
        string color = (string)ui["color"];
        Display(color == "green" ? online : color == "amber" ? waiting : idle,
            (string)ui["state"], (string)ui["detail"], (bool)ui["canStart"], (bool)ui["canStop"], (bool)ui["canExit"]);
        string error = (string)ui["error"];
        if (error.Length > 0) tray.ShowBalloonTip(4000, Title, error, ToolTipIcon.Warning);
    }

    protected override void Dispose(bool disposing) {
        if (disposing) {
            tray.Visible = false;
            tray.Dispose();
            menu.Dispose();
            dispatcher.Dispose();
            online.Dispose(); idle.Dispose(); waiting.Dispose();
            output.Dispose();
        }
        base.Dispose(disposing);
    }

    [STAThread]
    static void Main() {
        SetProcessDPIAware();
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        using (var app = new BridgeTray()) Application.Run(app);
    }
}
