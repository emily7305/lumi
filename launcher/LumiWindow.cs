// LumiWindow.exe - Lumi's own app window: a WebView2 page in a window without the Windows title bar.
// server.py starts it as   LumiWindow.exe <url> <profile folder>   and stops Lumi when it closes.
// The page draws its own strip with Minimize, Maximize and Close (web/app.js, "App window") and tells this
// window what to do with chrome.webview.postMessage. The strip is dragged through CSS `app-region: drag`.
// Maximized, it fills the whole screen and covers the taskbar, like a full-screen app: Windows lets only a window
// without a frame do that, so the frame goes while maximized and comes back when restored.
// Exit codes: 0 closed normally (or handed over to a Lumi window already open), 3 the WebView2 runtime is missing,
// 2 bad arguments. On anything but 0 within a few seconds, server.py opens Lumi in an Edge app window instead.
// Built by launcher\build.bat into app\ next to Microsoft's WebView2 files (C# 5, .NET Framework 4).
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("Lumi")]
[assembly: AssemblyProduct("Lumi")]
[assembly: AssemblyDescription("Lumi - your local AI studio")]
[assembly: AssemblyVersion("1.0.0.0")]

class LumiWindow : Form
{
    const int WM_NCCALCSIZE = 0x0083, WM_NCHITTEST = 0x0084, WM_SYSCOMMAND = 0x0112, SC_KEYMENU = 0xF100;
    const int HTCLIENT = 1, HTLEFT = 10, HTRIGHT = 11, HTTOP = 12, HTTOPLEFT = 13, HTTOPRIGHT = 14,
              HTBOTTOM = 15, HTBOTTOMLEFT = 16, HTBOTTOMRIGHT = 17;
    const int EDGE = 4;   // the resize edge around the page, in pixels (the page colour, so it doesn't show)

    [StructLayout(LayoutKind.Sequential)] struct RECT { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] struct NCCALCSIZE_PARAMS { public RECT r0, r1, r2; public IntPtr pos; }
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
    [DllImport("user32.dll")] static extern uint RegisterWindowMessage(string s);
    [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h, int attr, ref int val, int size);

    static readonly uint WM_SHOW_LUMI = RegisterWindowMessage("Lumi.ShowWindow");
    static readonly Color PAGE = Color.FromArgb(0x1C, 0x16, 0x22);   // --plum-900, the page colour in web/style.css

    readonly WebView2 web = new WebView2();
    readonly string url, profile;

    LumiWindow(string url, string profile)
    {
        this.url = url; this.profile = profile;
        Text = "Lumi";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        BackColor = PAGE;
        MinimumSize = new Size(420, 480);
        StartPosition = FormStartPosition.Manual;   // where it goes when restored: centred, at most 1280 by 820
        Rectangle work = Screen.PrimaryScreen.WorkingArea;
        Size = new Size(Math.Min(1280, work.Width - 80), Math.Min(820, work.Height - 80));
        Location = new Point(work.Left + (work.Width - Width) / 2, work.Top + (work.Height - Height) / 2);
        FullScreen();
        web.DefaultBackgroundColor = PAGE;
        web.Dock = DockStyle.Fill;
        Controls.Add(web);
        UpdateEdge();
        Load += async delegate
        {
            try
            {
                // Full screen covers the whole monitor, and there WebView2 sometimes stops showing new frames: clicks
                // and typing still work, but the window shows an old picture until Alt-Tab. Combining the page's layers
                // without the graphics card keeps it drawing. (--disable-direct-composition fixes it too, but breaks
                // dropdown menus.)
                var opts = new CoreWebView2EnvironmentOptions("--disable-gpu-compositing");
                var env = await CoreWebView2Environment.CreateAsync(null, profile, opts);
                await web.EnsureCoreWebView2Async(env);
            }
            catch (Exception e)
            {
                MessageBox.Show("Lumi's window couldn't start:\n" + e.Message, "Lumi", MessageBoxButtons.OK, MessageBoxIcon.Error);
                Environment.Exit(3);
            }
            var s = web.CoreWebView2.Settings;
            s.IsNonClientRegionSupportEnabled = true;   // `app-region: drag` in the page moves the window
            s.IsStatusBarEnabled = false;
            s.AreDevToolsEnabled = false;
            s.IsZoomControlEnabled = true;
            web.CoreWebView2.DocumentTitleChanged += delegate { Text = web.CoreWebView2.DocumentTitle; };
            web.CoreWebView2.NewWindowRequested += (o, e) =>   // links that open a new window go to the normal browser
            {
                e.Handled = true;
                if (e.Uri.StartsWith("https://") || e.Uri.StartsWith("http://")) Process.Start(e.Uri);
            };
            web.CoreWebView2.WebMessageReceived += (o, e) =>
            {
                string m = e.TryGetWebMessageAsString();
                if (m == "minimize") WindowState = FormWindowState.Minimized;
                else if (m == "maximize") { if (WindowState == FormWindowState.Maximized) WindowState = FormWindowState.Normal; else FullScreen(); }
                else if (m == "close") Close();
                else if (m == "state") SendState();
            };
            web.CoreWebView2.NavigationCompleted += delegate { SendState(); };
            web.Source = new Uri(url);
        };
        Resize += delegate
        {
            if (WindowState == FormWindowState.Normal && FormBorderStyle == FormBorderStyle.None)
                FormBorderStyle = FormBorderStyle.Sizable;   // restored: the frame (resizing, snapping) comes back
            else if (WindowState == FormWindowState.Maximized && FormBorderStyle != FormBorderStyle.None)
                BeginInvoke((MethodInvoker)FullScreen);       // maximized by Windows (double-click, snap, Win+Up)
            UpdateEdge(); SendState();
        };
        // Back in front (Alt-Tab, the taskbar): typing and clicks go to the page, not to the window around it.
        Activated += delegate { if (web.CoreWebView2 != null) web.Focus(); };
    }

    /// <summary>Maximize over the whole screen, taskbar included.</summary>
    void FullScreen()
    {
        if (FormBorderStyle == FormBorderStyle.None && WindowState == FormWindowState.Maximized) return;
        if (WindowState == FormWindowState.Maximized) WindowState = FormWindowState.Normal;   // re-maximize without the frame
        FormBorderStyle = FormBorderStyle.None;
        WindowState = FormWindowState.Maximized;
    }

    /// <summary>The page shows Maximize or Restore, and drops its outer edge when maximized.</summary>
    void SendState()
    {
        if (web.CoreWebView2 != null) web.CoreWebView2.PostWebMessageAsString(WindowState == FormWindowState.Maximized ? "maximized" : "normal");
    }
    void UpdateEdge()
    {
        bool full = WindowState == FormWindowState.Maximized;
        Padding = full ? Padding.Empty : new Padding(EDGE);
        if (!IsHandleCreated) return;
        int corners = full ? 1 : 2;   // DWMWCP_DONOTROUND full screen, DWMWCP_ROUND restored (Windows 11)
        DwmSetWindowAttribute(Handle, 33, ref corners, 4);
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        int dark = 1; DwmSetWindowAttribute(Handle, 20, ref dark, 4);   // dark frame and shadow (Windows 10 20H1+ and 11)
        UpdateEdge();   // corners: square full screen, round restored
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_NCCALCSIZE && m.WParam != IntPtr.Zero)
        {
            // No title bar: the client area takes the whole window. A window maximized with its frame hangs over the
            // screen edge by that frame, so pull it back in by that much.
            if (WindowState == FormWindowState.Maximized && FormBorderStyle != FormBorderStyle.None)
            {
                var p = (NCCALCSIZE_PARAMS)Marshal.PtrToStructure(m.LParam, typeof(NCCALCSIZE_PARAMS));
                int fx = GetSystemMetrics(32) + GetSystemMetrics(92), fy = GetSystemMetrics(33) + GetSystemMetrics(92);   // SM_CXFRAME, SM_CYFRAME, SM_CXPADDEDBORDER
                p.r0.Left += fx; p.r0.Right -= fx; p.r0.Top += fy; p.r0.Bottom -= fy;
                Marshal.StructureToPtr(p, m.LParam, false);
            }
            m.Result = IntPtr.Zero;
            return;
        }
        if (m.Msg == WM_NCHITTEST && WindowState != FormWindowState.Maximized)
        {
            base.WndProc(ref m);
            if ((int)m.Result != HTCLIENT) return;
            Point pt = PointToClient(new Point((short)((long)m.LParam & 0xFFFF), (short)(((long)m.LParam >> 16) & 0xFFFF)));
            bool l = pt.X < EDGE, r = pt.X >= ClientSize.Width - EDGE, t = pt.Y < EDGE, b = pt.Y >= ClientSize.Height - EDGE;
            m.Result = (IntPtr)(t && l ? HTTOPLEFT : t && r ? HTTOPRIGHT : b && l ? HTBOTTOMLEFT : b && r ? HTBOTTOMRIGHT
                : l ? HTLEFT : r ? HTRIGHT : t ? HTTOP : b ? HTBOTTOM : HTCLIENT);
            return;
        }
        // Alt pressed and let go on its own (it happens while Alt-Tabbing) would put the window in menu mode, where
        // the next click only ends that mode and looks ignored. Alt+Space still opens the window menu.
        if (m.Msg == WM_SYSCOMMAND && ((int)m.WParam & 0xFFF0) == SC_KEYMENU && m.LParam == IntPtr.Zero) return;
        if (m.Msg == WM_SHOW_LUMI)   // Lumi was opened again: show this window instead of a second one
        {
            if (WindowState == FormWindowState.Minimized) FullScreen();
            Activate(); SetForegroundWindow(Handle);
            return;
        }
        base.WndProc(ref m);
    }

    [STAThread]
    static int Main(string[] args)
    {
        if (args.Length < 2 || !args[0].StartsWith("http://127.0.0.1:")) return 2;
        try { SetProcessDpiAwarenessContext((IntPtr)(-4)); } catch (EntryPointNotFoundException) { }   // per-monitor v2: sharp text
        bool first;
        using (var one = new Mutex(true, "Lumi.Window", out first))
        {
            if (!first)
            {
                PostMessage((IntPtr)0xFFFF, WM_SHOW_LUMI, IntPtr.Zero, IntPtr.Zero);   // HWND_BROADCAST
                return 0;
            }
            try { CoreWebView2Environment.GetAvailableBrowserVersionString(); }
            catch (WebView2RuntimeNotFoundException) { return 3; }
            Directory.CreateDirectory(args[1]);
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            Application.Run(new LumiWindow(args[0], args[1]));
        }
        return 0;
    }
}
