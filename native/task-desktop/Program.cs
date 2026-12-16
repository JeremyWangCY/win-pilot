using System.Diagnostics;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.Win32;

namespace WinPilotTaskDesktop;

static class Program
{
    internal static readonly object OutputLock = new();
    internal static bool Stdio;
    internal static void Emit(object value) { if (!Stdio) return; lock(OutputLock) Console.WriteLine(System.Text.Json.JsonSerializer.Serialize(value)); }
    internal static JsonObject Fail(string code, string message, bool sent = false) => new() { ["ok"]=false,["error_code"]=code,["message"]=UiText.Failure(message),["outcome"]=sent?"unknown":"not_executed",["actionSent"]=sent,["retry"]=sent?"reobserve":"never" };
    [STAThread]
    static void Main(string[] args)
    {
        if(args.Length==1&&args[0]=="--enable-child-sessions") {
            Environment.ExitCode=Native.WTSEnableChildSessions(true)&&Native.WTSIsChildSessionsEnabled(out bool enabled)&&enabled?0:1;return;
        }
        if(args.Length==2 && args[0]=="--worker") { try{Worker.Run(args[1]).GetAwaiter().GetResult();}catch(Exception e){try{File.WriteAllText(args[1]+".worker-error",e.ToString());}catch{}} return; }
        // Read-only session inspection for the pre-flight check. No window, no
        // child session, no user input: it only reports what WTS already exposes.
        if(args.Length==1&&args[0]=="--session-state") {
            // This is a WinExe: it may have no console handle, and setting
            // Console.OutputEncoding would throw when stdout is redirected.
            // Write UTF-8 bytes to the stream directly instead.
            static void WriteLine(string text) {
                using var stdout=Console.OpenStandardOutput();
                byte[] bytes=new UTF8Encoding(false).GetBytes(text+"\n");
                stdout.Write(bytes,0,bytes.Length); stdout.Flush();
            }
            try { WriteLine(SessionProbe.Snapshot().ToJsonString()); Environment.ExitCode=0; }
            catch(Exception e) { WriteLine(new JsonObject { ["ok"]=false,["error"]=e.Message }.ToJsonString()); Environment.ExitCode=1; }
            return;
        }
        if(args.Length==2&&args[0]=="--restore-display-scale") { try{DisplayScale.Watch(args[1]);}catch{} return; }
        ApplicationConfiguration.Initialize();
        // The host process is per-monitor DPI aware, but a WinForms entry point
        // launched by itself (--setup-login) starts at system DPI without this, so
        // the dialog lays out for 100% on a 150% display and clips its own action
        // row. Apply the same mode the test harness applies before any form exists.
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        if(args.Length==1&&args[0]=="--setup-login") {
            using var dialog=new LoginSettingsDialog();Environment.ExitCode=dialog.ShowDialog()==DialogResult.OK?0:2;dialog.Login?.Dispose();return;
        }
        Stdio=args.Contains("--stdio");
        if(Stdio){Console.SetIn(new StreamReader(Console.OpenStandardInput(),Encoding.UTF8));Console.SetOut(new StreamWriter(Console.OpenStandardOutput(),new UTF8Encoding(false)){AutoFlush=true});}
        string instance=Guid.NewGuid().ToString();
        for(int i=0;i+1<args.Length;i++) if(args[i]=="--instance-id") instance=Guid.Parse(args[i+1]).ToString();
        Application.Run(new DesktopWindow(instance,args.Contains("--preview")));
        // Force clean process exit once the window closes so blocked stdio reads
        // or background RDP COM threads never delay the parent's stdout drain.
        Environment.Exit(0);
    }
}

static class Native
{
    internal static bool Mutation(string action)=>!new[]{"list_apps","list_windows","get_window","get_window_state","get_app_identity","screenshot","elements","read_clipboard","list_displays","cursor_position","wait"}.Contains(action);
    [DllImport("wtsapi32.dll",SetLastError=true)] internal static extern bool WTSIsChildSessionsEnabled(out bool enabled);
    [DllImport("wtsapi32.dll",SetLastError=true)] internal static extern bool WTSEnableChildSessions(bool enabled);
    internal static async Task EnableChildSessions(CancellationToken cancellation)
    {
        if(WTSEnableChildSessions(true))return;
        int error=Marshal.GetLastWin32Error();
        if(error!=5)throw new System.ComponentModel.Win32Exception(error);
        // One Windows UAC request for the exact child-session switch. No service,
        // password storage or general remote-desktop policy changes are needed.
        var start=new ProcessStartInfo(Environment.ProcessPath!){UseShellExecute=true,Verb="runas"};
        start.ArgumentList.Add("--enable-child-sessions");
        using var enable=await Task.Run(()=>Process.Start(start),cancellation)??throw new IOException("Windows 未启动独立桌面启用程序。");
        await enable.WaitForExitAsync(cancellation);
        if(enable.ExitCode!=0||!WTSIsChildSessionsEnabled(out bool enabled)||!enabled)throw new InvalidOperationException("Windows 尚未启用独立桌面。");
    }
    [DllImport("wtsapi32.dll",EntryPoint="WTSGetChildSessionId",SetLastError=true)] static extern bool GetChildSessionIdRaw(out uint id);
    internal static bool WTSGetChildSessionId(out uint id){bool success=GetChildSessionIdRaw(out id);int error=Marshal.GetLastWin32Error();return ChildSessionQuery.IsKnown(success,id,error);}
    [DllImport("wtsapi32.dll",SetLastError=true)] internal static extern bool WTSLogoffSession(IntPtr server,uint session,bool wait);
    [DllImport("wtsapi32.dll",CharSet=CharSet.Unicode,SetLastError=true)]static extern bool WTSQuerySessionInformationW(IntPtr server,uint session,int kind,out IntPtr buffer,out uint bytes);
    [DllImport("wtsapi32.dll")]static extern void WTSFreeMemory(IntPtr memory);
    internal static bool SessionExists(uint session){
        bool success=WTSQuerySessionInformationW(IntPtr.Zero,session,8,out IntPtr buffer,out uint bytes);int error=Marshal.GetLastWin32Error();
        try{if(success)return bytes>=4;if(error is 2 or 7022)return false;throw new System.ComponentModel.Win32Exception(error);}finally{if(buffer!=IntPtr.Zero)WTSFreeMemory(buffer);}
    }
    [DllImport("user32.dll")] internal static extern bool ReleaseCapture();
    [DllImport("user32.dll")] internal static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] internal static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] internal static extern bool ShowWindow(IntPtr hwnd,int command);
    [DllImport("user32.dll",SetLastError=true)]internal static extern bool PrintWindow(IntPtr window,IntPtr dc,uint flags);
    [DllImport("user32.dll",EntryPoint="SendMessageW")]internal static extern IntPtr SendWindowMessage(IntPtr window,int message,IntPtr wParam,IntPtr lParam);
    [DllImport("user32.dll",EntryPoint="PostMessageW")]internal static extern bool PostWindowMessage(IntPtr window,int message,IntPtr wParam,IntPtr lParam);
    [DllImport("user32.dll")] internal static extern bool IsChild(IntPtr parent,IntPtr child);
    internal delegate bool ChildWindowVisitor(IntPtr window,IntPtr state);
    [DllImport("user32.dll")]internal static extern bool EnumWindows(ChildWindowVisitor visitor,IntPtr state);
    [DllImport("user32.dll")]internal static extern bool EnumChildWindows(IntPtr parent,ChildWindowVisitor visitor,IntPtr state);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]internal static extern int GetClassNameW(IntPtr hwnd,StringBuilder text,int maxCount);
    [DllImport("user32.dll",CharSet=CharSet.Unicode)]internal static extern int GetWindowTextW(IntPtr hwnd,StringBuilder text,int maxCount);
    [DllImport("user32.dll")] internal static extern uint GetWindowThreadProcessId(IntPtr hwnd,out uint process);
    [DllImport("kernel32.dll")] internal static extern bool ProcessIdToSessionId(uint process,out uint session);
    internal static bool WindowBelongsToOtherSession(IntPtr window,uint session){
        if(!IsWindow(window))return false;
        GetWindowThreadProcessId(window,out uint process);
        return !ProcessIdToSessionId(process,out uint actual)||actual!=session;
    }
    [DllImport("user32.dll")] internal static extern short VkKeyScanW(char ch);
    [DllImport("user32.dll")] internal static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
    internal static bool InputDown(int key){
        if((key==1||key==2)&&GetSystemMetrics(23)!=0)key=3-key;
        return (GetAsyncKeyState(key)&0x8000)!=0;
    }
    [DllImport("user32.dll")] internal static extern uint MapVirtualKeyW(uint code,uint type);
    // The child session must look like the user's own desktop, so the RDP client
    // is told the same pixel size and the same scale factor. GetSystemMetrics
    // returns physical pixels because this process is per-monitor DPI aware.
    [DllImport("user32.dll")] internal static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")] static extern uint GetDpiForSystem();
    const int SM_CXSCREEN=0,SM_CYSCREEN=1;
    internal static (int Width,int Height) PrimaryDesktopSize()
    {
        int width=GetSystemMetrics(SM_CXSCREEN),height=GetSystemMetrics(SM_CYSCREEN);
        // A headless or just-started session can report zero; keep the old default.
        return width>0&&height>0?(width,height):(1280,800);
    }
    /// <summary>
    /// Scale factor in percent (100,125,150,...) of the main desktop. The system
    /// DPI reflects the primary monitor, which is what the child session mirrors;
    /// the window's own DPI is only a fallback because the task window can be
    /// moved to a secondary monitor with a different scale.
    /// </summary>
    internal static uint DesktopScalePercent(IntPtr window)
    {
        uint dpi=GetDpiForSystem();
        if(dpi==0)dpi=window!=IntPtr.Zero?GetDpiForWindow(window):0;
        if(dpi==0)dpi=96;
        return (uint)Math.Round(dpi*100.0/96.0);
    }
    internal static void SendKeys(object client,(uint vk,bool up,bool extended)[] events)=>RdpKeyboard.Send(client,events);
    [ComImport,Guid("302D8188-0052-4807-806A-362B628F9AC5"),InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    internal interface ExtendedSettings
    {
        void SetProperty([MarshalAs(UnmanagedType.BStr)] string name,[In,MarshalAs(UnmanagedType.Struct)] ref object value);
        void GetProperty([MarshalAs(UnmanagedType.BStr)] string name,[Out,MarshalAs(UnmanagedType.Struct)] out object value);
    }
}

sealed class RdpView : AxHost,IMessageFilter
{
    public RdpView():base("8B918B82-7985-4C24-89DF-C33AD2BBFBCD") { Application.AddMessageFilter(this);inputWindowTimer.Tick+=(_,_)=>BindInputWindows(); }
    public object Client => GetOcx();
    public bool AllowUserInput;
    public Func<Task<bool>>? AcquireUserInput;
    public Action? UserActivity;
    readonly List<Message> queuedInput=new();
    readonly List<InputWindow> inputWindows=new();
    readonly System.Windows.Forms.Timer inputWindowTimer=new(){Interval=250};
    volatile bool replayingInput;
    readonly HashSet<long> heldInput=new();
    internal Func<int,bool> InputIsDown=Native.InputDown;
    public bool HasHeldUserInput {get{
        // Native capture/IME windows can consume an up outside this subtree.
        // Reconcile only inputs already tracked here; never record global input.
        heldInput.RemoveWhere(key=>!InputIsDown(key>0?(int)key:key switch{-1=>1,-2=>2,-3=>4,-4=>5,-5=>6,_=>0}));
        return heldInput.Count>0;
    }}
    public void ReleaseUserInputTracking()=>heldInput.Clear();
    bool acquiringInput;
    static bool IsInput(int message)=>(message>=0x100&&message<=0x109)||(message>=0x200&&message<=0x20e)||(message>=0x240&&message<=0x24f);
    public bool PreFilterMessage(ref Message message){
        if(!IsHandleCreated||(message.HWnd!=Handle&&!Native.IsChild(Handle,message.HWnd))||!IsInput(message.Msg))return false;
        if(message.Msg is 0x100 or 0x104)heldInput.Add(message.WParam.ToInt64());
        if(message.Msg is 0x101 or 0x105)heldInput.Remove(message.WParam.ToInt64());
        int button=message.Msg switch {0x201 or 0x203 or 0x202=>1,0x204 or 0x206 or 0x205=>2,0x207 or 0x209 or 0x208=>3,0x20b or 0x20d or 0x20c=>4,_=>0};
        if(button==4&&((message.WParam.ToInt64()>>16)&0xffff)==2)button=5;
        if(button>0){if(message.Msg is 0x202 or 0x205 or 0x208 or 0x20c)heldInput.Remove(-button);else heldInput.Add(-button);}
        if(AllowUserInput&&!acquiringInput){UserActivity?.Invoke();return false;}
        if(AcquireUserInput==null)return true;
        // Hover does not take control. Preserve the first gesture while the
        // worker confirms its input has stopped, then deliver in original order.
        if(!acquiringInput&&message.Msg==0x200)return true;
        if(queuedInput.Count>=512){queuedInput.Clear();AcquireUserInput=null;return true;}
        if(message.Msg==0x200&&queuedInput.Count>0&&queuedInput[^1].Msg==0x200)queuedInput[^1]=message;else queuedInput.Add(message);UserActivity?.Invoke();
        if(!acquiringInput){acquiringInput=true;_=AcquireAndReplay();}
        return true;
    }
    async Task AcquireAndReplay(){
        try{
            bool allowed=AcquireUserInput!=null&&await AcquireUserInput();
            if(!allowed||!AllowUserInput||IsDisposed||AcquireUserInput==null)return;
            foreach(var message in queuedInput.ToArray())ReplayInput(message);
        }catch(Exception e){AllowUserInput=false;Program.Emit(new{@event="manual_input_failed",message=e.Message});}
        finally{queuedInput.Clear();acquiringInput=false;}
    }
    void ReplayInput(Message message){
        if(IsDisposed||!AllowUserInput||!Native.IsWindow(message.HWnd)||(message.HWnd!=Handle&&!Native.IsChild(Handle,message.HWnd)))return;
        replayingInput=true;try{Native.SendWindowMessage(message.HWnd,message.Msg,message.WParam,message.LParam);}finally{replayingInput=false;}
    }
    void ReceiveInput(Message message){if(IsDisposed)return;if(!PreFilterMessage(ref message))ReplayInput(message);}
    sealed class InputWindow : NativeWindow {
        readonly RdpView owner;
        internal InputWindow(RdpView view,IntPtr window){owner=view;AssignHandle(window);}
        protected override void WndProc(ref Message message){
            // Native ActiveX child windows also receive synchronous messages,
            // which never pass through WinForms' IMessageFilter.
            if(IsInput(message.Msg)&&!owner.replayingInput){
                var copy=message;
                if(owner.InvokeRequired){try{owner.BeginInvoke(new Action(()=>owner.ReceiveInput(copy)));}catch(InvalidOperationException){}}
                else owner.ReceiveInput(copy);
                return;
            }
            base.WndProc(ref message);
        }
    }
    void BindInputWindows(){
        if(!IsHandleCreated||IsDisposed)return;
        inputWindows.RemoveAll(window=>window.Handle==IntPtr.Zero);
        Native.EnumChildWindows(Handle,(window,_)=>{
            Native.GetWindowThreadProcessId(window,out uint process);
            if(process==(uint)Environment.ProcessId&&Control.FromHandle(window)==null&&!inputWindows.Any(bound=>bound.Handle==window))try{inputWindows.Add(new(this,window));}catch(InvalidOperationException){}
            return true;
        },IntPtr.Zero);
    }
    protected override void OnHandleCreated(EventArgs e){base.OnHandleCreated(e);inputWindowTimer.Start();BindInputWindows();}
    protected override void WndProc(ref Message message){if(IsHandleCreated&&IsInput(message.Msg)&&!replayingInput){ReceiveInput(message);return;}base.WndProc(ref message);}
    protected override void Dispose(bool disposing){if(disposing){Application.RemoveMessageFilter(this);inputWindowTimer.Dispose();foreach(var window in inputWindows)window.ReleaseHandle();inputWindows.Clear();}base.Dispose(disposing);}
}

sealed class DesktopWindow : Form
{
    readonly string instance, token=Convert.ToHexString(System.Security.Cryptography.RandomNumberGenerator.GetBytes(32));
    readonly bool previewOnly;
    readonly int parentSession=Process.GetCurrentProcess().SessionId;
    readonly string parentUserSid=ProcessIdentity.Capture((uint)Environment.ProcessId).User;
    readonly string pipeName, configPath, helperPath;
    readonly Panel canvas=new(){Dock=DockStyle.Fill,BackColor=Palette.PaperTile};
    readonly Label notice=new(){Dock=DockStyle.Fill,TextAlign=ContentAlignment.MiddleCenter,ForeColor=Palette.InkFaint,Font=new Font("Microsoft YaHei UI",13)};
    readonly Label badge=new(){AutoSize=false,Dock=DockStyle.Fill,ForeColor=Palette.Ink,TextAlign=ContentAlignment.MiddleLeft,Padding=new Padding(24,0,0,0),AutoEllipsis=true};
    readonly CancellationTokenSource lifetime=new();
    readonly CancellationTokenSource startupCancellation=new();
    readonly Dictionary<string,TaskCompletionSource<JsonObject>> pending=new();
    readonly SemaphoreSlim pipeWrite=new(1,1);
    readonly SemaphoreSlim startupGate=new(1,1);
    readonly System.Windows.Forms.Timer timer=new(){Interval=500};
    readonly System.Windows.Forms.Timer startupTimer=new(){Interval=25};
    readonly bool remoteWatchdogDisabled=SessionWatchdog.IsRemoteWatchdogDisabled(Environment.GetEnvironmentVariable("WIN_PILOT_DISABLE_REMOTE_WATCHDOG"));
    readonly int idleTimeoutSeconds=SessionWatchdog.ParseIdleTimeoutSeconds(Environment.GetEnvironmentVariable("WIN_PILOT_TASK_DESKTOP_IDLE_SEC"));
    System.Threading.Timer? watchdogTimer;
    int watchdogInFlight, shutdownGate, activeExecutions, consecutiveRemoteExposureHits;
    long lastActivityMs=Environment.TickCount64;
    RdpView? view; NamedPipeServerStream? pipe; StreamWriter? writer;
    Task? acceptWorkerTask,bootstrapTask;
    bool bootstrapCleanupConfirmed;
    TaskCompletionSource<bool> workerReady=new(TaskCreationOptions.RunContinuationsAsynchronously);
    readonly TaskCompletionSource<bool> rdpConnected=new(TaskCreationOptions.RunContinuationsAsynchronously);
    readonly TaskCompletionSource<bool> startupMarkersReady=new(TaskCreationOptions.RunContinuationsAsynchronously);
    readonly TaskCompletionSource<bool> loginCompleted=new(TaskCreationOptions.RunContinuationsAsynchronously);
    volatile uint childSession=uint.MaxValue; HashSet<uint> sessionBaseline=new(); bool paused=true, shutdownComplete, bootstrapStarted, workerAuthenticated, sessionInvalidated;
    volatile bool takeover, awaitingHuman, closing, opening, connected;
    void TouchActivity()=>Interlocked.Exchange(ref lastActivityMs,Environment.TickCount64);
    ProcessIdentity.Info? workerIdentity;
    string state="idle",lastError="",activeStepText="";
    DateTime connectStarted,lastSessionWaitNotice;
    // WTS session enumeration blocks for about a minute while a child session is
    // being created. Calling it on the UI thread froze the timer and the RDP startup
    // sequence, so it now runs only on a background thread and every UI-thread check
    // reads this cached snapshot instead.
    readonly object liveLock=new(); HashSet<uint> liveSnapshot=new(); Task? liveRefresh; long lastSlowEnumerateMs;
    HashSet<uint> LiveSnapshot(){lock(liveLock)return new(liveSnapshot);}
    bool LiveCached(uint id){lock(liveLock)return liveSnapshot.Contains(id);}
    void RefreshLiveSessions()
    {
        if(liveRefresh is {IsCompleted:false})return;
        liveRefresh=Task.Run(()=>{
            long started=Environment.TickCount64;
            try{var live=ChildSessionQuery.LiveSessions();lock(liveLock)liveSnapshot=live;}catch{}
            long elapsed=Environment.TickCount64-started;
            if(elapsed>250&&elapsed-lastSlowEnumerateMs>250){
                lastSlowEnumerateMs=elapsed;
                Program.Emit(new{@event="startup_isolation",instance_id=instance,stage="session_enumerate_slow",windows_session_id=(uint?)null,marker=(string?)null,elapsed_ms=elapsed,timestamp=DateTime.UtcNow.ToString("O")});
            }
        });
    }
    bool TryResolveCached(out uint sid,out string pending)
    {
        uint? reported=ChildSessionQuery.ReportedChild(out uint value)?value:null;
        return ChildSessionQuery.TryResolve(LiveSnapshot(),sessionBaseline,(uint)parentSession,reported,out sid,out pending);
    }
    readonly Button controlToggle,minimizeWindow,windowSize,pinWindow;
    readonly ToolStripMenuItem loginSettings;
    readonly ContextMenuStrip windowMenu=new();
    readonly ToolTip windowHints=new(){ShowAlways=true};
    Rectangle compactBounds, expandedRestoreBounds;
    bool expanded, collapsed;
    long lastManualInput;
    long manualInputVersion;
    bool windowsLoginRequested,connectionRequested;
    public DesktopWindow(string id,bool preview=false)
    {
        instance=id;previewOnly=preview; pipeName="win-pilot-task-"+id;
        configPath=Path.Combine(Path.GetTempPath(),"win-pilot", "task-desktop-"+id+".json");
        helperPath=Path.GetFullPath(Path.Combine(AppContext.BaseDirectory,"..","win-pilot-helper.ps1"));
        Text=UiText.WindowTitle;FormBorderStyle=FormBorderStyle.None;DoubleBuffered=true;
        ClientSize=new(432,300);MinimumSize=new(360,240);StartPosition=FormStartPosition.Manual;TopMost=true;Padding=new Padding(1);
        var work=Screen.PrimaryScreen!.WorkingArea;Location=new(Math.Max(work.Left,work.Right-Width-16),Math.Max(work.Top,work.Bottom-Height-16));
        BackColor=Palette.Paper; ForeColor=Palette.Ink; Font=new Font("Microsoft YaHei UI",9);
        var top=new Panel(){Dock=DockStyle.Top,Height=38};
        var tools=new FlowLayoutPanel(){Dock=DockStyle.Right,AutoSize=true,AutoSizeMode=AutoSizeMode.GrowAndShrink,Padding=new Padding(0,6,6,6),WrapContents=false};
        loginSettings=MenuItem(UiText.MenuLoginSettings,()=>{using var dialog=new LoginSettingsDialog();dialog.ShowDialog(this);dialog.Login?.Dispose();return Task.CompletedTask;});
        windowMenu.BackColor=Palette.Paper;windowMenu.ForeColor=ForeColor;windowMenu.Font=Font;
        windowMenu.Items.Add(loginSettings);top.ContextMenuStrip=windowMenu;badge.ContextMenuStrip=windowMenu;
        controlToggle=Button(UiText.TakeOver,ToggleControl);controlToggle.Name="task-window-control";controlToggle.AccessibleName=UiText.TakeOver;
        controlToggle.AutoSize=false;controlToggle.Size=new(64,26);controlToggle.TextAlign=ContentAlignment.MiddleCenter;
        controlToggle.Padding=Padding.Empty;controlToggle.Margin=new Padding(2,0,8,0);controlToggle.Font=new Font("Microsoft YaHei UI",8.5f);controlToggle.TabStop=false;controlToggle.Visible=false;
        controlToggle.FlatAppearance.BorderSize=0;controlToggle.FlatAppearance.MouseOverBackColor=Palette.Paper;controlToggle.FlatAppearance.MouseDownBackColor=Palette.Paper;
        bool controlHot=false;
        controlToggle.MouseEnter+=(_,_)=>{controlHot=true;controlToggle.Invalidate();};
        controlToggle.MouseLeave+=(_,_)=>{controlHot=false;controlToggle.Invalidate();};
        controlToggle.Paint+=(_,e)=>{
            bool highlighted=takeover||awaitingHuman;
            Color bg=highlighted?(controlHot?ControlPaint.Dark(Palette.Accent,0.08f):Palette.Accent):(controlHot?Palette.Hover:Palette.PaperTile);
            Color fg=highlighted?Color.White:Palette.Ink;
            Color bd=highlighted?bg:Palette.Line;
            PaintPillButton(e.Graphics,controlToggle.ClientRectangle,controlToggle.Text,controlToggle.Font,bg,fg,bd);
        };
        minimizeWindow=Button("",()=>{ToggleCollapsed();return Task.CompletedTask;});minimizeWindow.Name="task-window-minimize";minimizeWindow.AccessibleName=UiText.MinimizeWindow;
        minimizeWindow.Paint+=(_,e)=>PaintGlyph(e.Graphics,minimizeWindow.ClientRectangle,Glyph.Minimize);
        windowSize=Button("",()=>{ToggleWindowSize();return Task.CompletedTask;});windowSize.Name="task-window-size";windowSize.AccessibleName=UiText.ResizeToggle;
        windowSize.Paint+=(_,e)=>PaintGlyph(e.Graphics,windowSize.ClientRectangle,expanded?Glyph.Restore:Glyph.Expand);
        pinWindow=Button("",()=>{TopMost=!TopMost;pinWindow!.Invalidate();return Task.CompletedTask;});pinWindow.Name="task-window-pin";pinWindow.AccessibleName=UiText.PinToggle;
        pinWindow.Paint+=(_,e)=>PaintGlyph(e.Graphics,pinWindow.ClientRectangle,Glyph.Pin,TopMost);
        var closeWindow=Button("",()=>{Close();return Task.CompletedTask;});closeWindow.AccessibleName=UiText.CloseWindow;
        bool closeHot=false;
        closeWindow.MouseEnter+=(_,_)=>{closeHot=true;closeWindow.Invalidate();};
        closeWindow.MouseLeave+=(_,_)=>{closeHot=false;closeWindow.Invalidate();};
        closeWindow.Paint+=(_,e)=>PaintGlyph(e.Graphics,closeWindow.ClientRectangle,Glyph.Close,ink:closeHot?Color.White:null);
        foreach(var button in new[]{minimizeWindow,windowSize,pinWindow,closeWindow}){button.AutoSize=false;button.Size=new(30,26);button.Margin=new Padding(2,0,1,0);button.FlatAppearance.BorderSize=0;button.FlatAppearance.MouseOverBackColor=Palette.Hover;button.FlatAppearance.MouseDownBackColor=Palette.LineSoft;button.TabStop=false;}
        closeWindow.FlatAppearance.MouseOverBackColor=Palette.Danger;closeWindow.FlatAppearance.MouseDownBackColor=ControlPaint.Dark(Palette.Danger,0.1f);
        badge.Paint+=(_,e)=>{
            e.Graphics.SmoothingMode=System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
            float cy=badge.ClientSize.Height/2f;
            using var dot=new SolidBrush(StateTone());e.Graphics.FillEllipse(dot,10.5f,cy-3.5f,7,7);
        };
        windowHints.SetToolTip(controlToggle,UiText.HintTakeOver);windowHints.SetToolTip(minimizeWindow,UiText.HintMinimize);windowHints.SetToolTip(windowSize,UiText.HintResize);windowHints.SetToolTip(pinWindow,UiText.HintPin);windowHints.SetToolTip(closeWindow,UiText.HintClose);
        tools.Controls.AddRange([controlToggle,minimizeWindow,windowSize,pinWindow,closeWindow]);top.Controls.Add(badge);top.Controls.Add(tools);
        Controls.Add(canvas);Controls.Add(top);canvas.Controls.Add(notice);
        foreach(var surface in new Control[]{top,badge}){
            surface.MouseDown+=(_,e)=>{
                if(e.Button!=MouseButtons.Left)return;
                if(e.Clicks==2){if(collapsed)ToggleCollapsed();else ToggleWindowSize();return;}
                Native.ReleaseCapture();
                Native.SendWindowMessage(Handle,0x00A1,(IntPtr)2,IntPtr.Zero);
            };
        }
        Paint+=(_,e)=>{if(dwmFrame)return;using var border=new Pen(Palette.Line);e.Graphics.DrawRectangle(border,0,0,Width-1,Height-1);};
        top.Paint+=(_,e)=>{using var rule=new Pen(Palette.LineSoft);e.Graphics.DrawLine(rule,0,top.Height-1,top.Width,top.Height-1);};
        Deactivate+=(_,_)=>view?.ReleaseUserInputTracking();
        notice.Font=new Font(Font.FontFamily,10);
        notice.Text=previewOnly?UiText.PreviewCanvas:UiText.WaitConnecting;
        Shown+=(_,_)=>{ UpdateState(); if(Program.Stdio)_=Task.Run(ReadCommands); };
        timer.Tick+=(_,_)=>Poll();timer.Start();
        startupTimer.Tick+=(_,_)=>{RefreshLiveSessions();PrepareStartupMarkers();};
        if(!previewOnly&&(!remoteWatchdogDisabled||idleTimeoutSeconds>0))
            watchdogTimer=new System.Threading.Timer(_=>WatchdogTick(),null,SessionWatchdog.WatchdogIntervalMs,SessionWatchdog.WatchdogIntervalMs);
        FormClosing+=(_,e)=>{if(!shutdownComplete){e.Cancel=true;_=Shutdown();}};
        Disposed+=(_,_)=>{watchdogTimer?.Dispose();watchdogTimer=null;windowMenu.Dispose();windowHints.Dispose();};
    }
    protected override bool ShowWithoutActivation=>previewOnly;
    protected override CreateParams CreateParams {
        get {
            var cp=base.CreateParams;
            cp.Style|=0x00020000|0x00080000; // WS_MINIMIZEBOX | WS_SYSMENU: lets borderless form minimize/restore cleanly
            return cp;
        }
    }
    // Windows 11 rounds and outlines a borderless window when asked; older builds
    // reject the attributes and keep the painted 1px frame.
    bool dwmFrame;
    [System.Runtime.InteropServices.DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr hwnd,int attribute,ref int value,int size);
    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        int round=2,border=Palette.Line.R|Palette.Line.G<<8|Palette.Line.B<<16;
        dwmFrame=DwmSetWindowAttribute(Handle,33,ref round,4)==0&&DwmSetWindowAttribute(Handle,34,ref border,4)==0;
    }
    Color StateTone()=>previewOnly?Palette.InkFaint:state switch{
        "running" => Palette.Accent,
        "ready" when !paused => Palette.Accent,
        "awaiting_human" => Palette.Accent,
        "pausing" or "takeover" or "ready" or "needs_preparation" or "login_settings" => Palette.Amber,
        "error" or "disconnected" => Palette.Danger,
        _ => Palette.InkFaint,
    };
    void ToggleCollapsed()
    {
        // Collapsing into a 38px header bar keeps WindowState == Normal so
        // mstscax.dll never receives SIZE_MINIMIZED (which triggers Windows'
        // RemoteDesktop_SuppressWhenMinimized and detaches child-session SendInput).
        var work=Screen.FromControl(this).WorkingArea;
        if(!collapsed){
            expandedRestoreBounds=Bounds;
            MinimumSize=new(260,40);
            ClientSize=new(Math.Min(360,Math.Max(280,Width)),38);
            Location=new(Math.Clamp(Left,work.Left,Math.Max(work.Left,work.Right-Width)),Math.Clamp(Top,work.Top,Math.Max(work.Top,work.Bottom-Height)));
            collapsed=true;
        } else {
            collapsed=false;
            MinimumSize=new(360,240);
            if(expandedRestoreBounds.Width>0&&expandedRestoreBounds.Height>0)Bounds=expandedRestoreBounds;
            Location=new(Math.Clamp(Left,work.Left,Math.Max(work.Left,work.Right-Width)),Math.Clamp(Top,work.Top,Math.Max(work.Top,work.Bottom-Height)));
        }
        minimizeWindow.Invalidate();
    }
    void ToggleWindowSize()
    {
        if(collapsed)ToggleCollapsed();
        var work=Screen.FromControl(this).WorkingArea;
        if(!expanded){compactBounds=Bounds;ClientSize=new(Math.Min(960,Math.Max(360,work.Width-40)),Math.Min(660,Math.Max(290,work.Height-60)));Location=new(work.Left+(work.Width-Width)/2,work.Top+(work.Height-Height)/2);}
        else {Bounds=compactBounds;Location=new(Math.Clamp(Left,work.Left,Math.Max(work.Left,work.Right-Width)),Math.Clamp(Top,work.Top,Math.Max(work.Top,work.Bottom-Height)));}
        expanded=!expanded;windowSize.AccessibleName=expanded?UiText.ResizeCollapse:UiText.ResizeToggle;windowSize.Invalidate();
        ConfigureManualInput();UpdateState();
    }
    void ConfigureManualInput(){if(view!=null)view.AcquireUserInput=null;}
    async Task ToggleControl()
    {
        if(closing||previewOnly||!connected)return;
        TouchActivity();
        if(takeover){
            if(workerReady.Task.IsCompletedSuccessfully&&writer!=null)await Resume();
            else {takeover=false;UpdateState();}
            return;
        }
        if(!expanded)ToggleWindowSize();
        var result=await Pause(true);
        if(result["ok"]?.GetValue<bool>()==true&&!closing){
            awaitingHuman=false;
            view?.Focus();
        }
    }
    async Task<JsonObject> HandOff()
    {
        if(closing||startupCancellation.IsCancellationRequested)return Program.Fail("task_desktop_closed","任务窗口正在结束，拒绝新操作。");
        if(previewOnly)return Program.Fail("task_desktop_preview_only","当前窗口仅供预览，不执行电脑动作。");
        Show();
        if(WindowState==FormWindowState.Minimized){WindowState=FormWindowState.Normal;Native.ShowWindow(Handle,9);}
        else Native.ShowWindow(Handle,5);
        if(!expanded)ToggleWindowSize();
        Activate();
        var result=await Pause(false);
        if(result["ok"]?.GetValue<bool>()!=true)return result;
        takeover=false;awaitingHuman=true;state="awaiting_human";lastError="";UpdateState();
        return Snapshot();
    }
    ToolStripMenuItem MenuItem(string text,Func<Task> action)
    {
        var item=new ToolStripMenuItem(text);item.Click+=async(_,_)=>{try{await action();}catch(Exception e){Error(e.Message);}};return item;
    }
    // Toolbar glyphs are drawn rather than typed. A text arrow or multiplication
    // sign picks up whatever the font renders, which drifts between Windows builds
    // and looks nothing like the rest of the product; these are fixed 20x20
    // strokes on a 1.4px grid in the same ink as the labels.
    enum Glyph { Minimize, Expand, Restore, Pin, Close }
    static void PaintPillButton(Graphics g,Rectangle bounds,string text,Font font,Color fill,Color ink,Color border)
    {
        g.SmoothingMode=System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        g.Clear(Palette.Paper);
        var rect=new RectangleF(0.5f,0.5f,Math.Max(1,bounds.Width-1.5f),Math.Max(1,bounds.Height-1.5f));
        float r=rect.Height/2f;
        using var path=new System.Drawing.Drawing2D.GraphicsPath();
        path.AddArc(rect.X,rect.Y,r*2,r*2,90,180);
        path.AddArc(rect.Right-r*2,rect.Y,r*2,r*2,270,180);
        path.CloseFigure();
        using(var brush=new SolidBrush(fill))g.FillPath(brush,path);
        using(var pen=new Pen(border,1f))g.DrawPath(pen,path);
        TextRenderer.DrawText(g,text,font,bounds,ink,TextFormatFlags.HorizontalCenter|TextFormatFlags.VerticalCenter|TextFormatFlags.SingleLine|TextFormatFlags.NoPadding);
    }
    static void PaintGlyph(Graphics g,Rectangle bounds,Glyph glyph,bool active=false,Color? ink=null)
    {
        g.SmoothingMode=System.Drawing.Drawing2D.SmoothingMode.AntiAlias;
        g.PixelOffsetMode=System.Drawing.Drawing2D.PixelOffsetMode.Half;
        float cx=bounds.Width/2f, cy=bounds.Height/2f;
        using var pen=new Pen(ink??Palette.Ink,1.4f){StartCap=System.Drawing.Drawing2D.LineCap.Round,EndCap=System.Drawing.Drawing2D.LineCap.Round,LineJoin=System.Drawing.Drawing2D.LineJoin.Round};
        switch(glyph){
            case Glyph.Minimize:
                g.DrawLine(pen,cx-5,cy+1,cx+5,cy+1);
                break;
            case Glyph.Expand:
                // Two opposing corners: the conventional "make bigger" mark.
                g.DrawLines(pen,[new PointF(cx-5,cy+1),new PointF(cx-5,cy+5),new PointF(cx-1,cy+5)]);
                g.DrawLines(pen,[new PointF(cx+5,cy-1),new PointF(cx+5,cy-5),new PointF(cx+1,cy-5)]);
                g.DrawLine(pen,cx-5,cy+5,cx+5,cy-5);
                break;
            case Glyph.Restore:
                g.DrawLines(pen,[new PointF(cx-5,cy-1),new PointF(cx-5,cy-5),new PointF(cx-1,cy-5)]);
                g.DrawLines(pen,[new PointF(cx+5,cy+1),new PointF(cx+5,cy+5),new PointF(cx+1,cy+5)]);
                g.DrawLine(pen,cx+5,cy-5,cx-5,cy+5);
                break;
            case Glyph.Pin:
                using(var path=new System.Drawing.Drawing2D.GraphicsPath()){
                    path.AddPolygon([new PointF(cx-5,cy-4),new PointF(cx+5,cy-4),new PointF(cx+5,cy-2),new PointF(cx+3,cy-2),
                        new PointF(cx+3,cy+2),new PointF(cx+6,cy+5),new PointF(cx-6,cy+5),new PointF(cx-3,cy+2),new PointF(cx-3,cy-2),new PointF(cx-5,cy-2)]);
                    // Pinned state uses the ink fill rather than the blue accent: a
                    // solid blue pin reads as a coloured block at this size, while
                    // ink keeps the toolbar monochrome and the state still obvious.
                    if(active){using var fill=new SolidBrush(Palette.Ink);g.FillPath(fill,path);}
                    g.DrawPath(pen,path);
                }
                g.DrawLine(pen,cx,cy+5,cx,cy+9);
                break;
            case Glyph.Close:
                g.DrawLine(pen,cx-4,cy-4,cx+4,cy+4);
                g.DrawLine(pen,cx+4,cy-4,cx-4,cy+4);
                break;
        }
    }
    Button Button(string text,Func<Task> action)
    {
        var b=new Button(){Text=text,AutoSize=true,Height=32,FlatStyle=FlatStyle.Flat,Margin=new Padding(4,0,4,0),BackColor=Palette.Paper,ForeColor=Palette.Ink};
        b.FlatAppearance.BorderSize=1;b.FlatAppearance.BorderColor=Palette.LineSoft;b.FlatAppearance.MouseOverBackColor=Palette.Hover;
        b.Click+=async(_,_)=>{try{await action();}catch(Exception e){Error(e.Message);}};return b;
    }
    JsonObject Snapshot()=>new(){["ok"]=true,["instance_id"]=instance,["preview_only"]=previewOnly,["state"]=state,["windows_session_id"]=childSession==uint.MaxValue?null:childSession,["parent_windows_session_id"]=parentSession,["startup_isolation_ready"]=startupMarkersReady.Task.IsCompletedSuccessfully,["worker_ready"]=workerReady.Task.IsCompletedSuccessfully&&writer!=null&&connected,["paused"]=paused,["takeover"]=takeover,["awaiting_human"]=awaitingHuman,["visible"]=Visible&&!IsDisposed,["connected"]=connected,["message"]=lastError,["host_pid"]=Environment.ProcessId};
    void UpdateState()
    {
        string baseBadge=previewOnly?UiText.PreviewBadge:UiText.Badge(state,paused);
        badge.Text=(!previewOnly&&state=="running"&&!string.IsNullOrEmpty(activeStepText))?$"{baseBadge} · {activeStepText}":baseBadge;
        badge.Invalidate();
        loginSettings.Enabled=!previewOnly&&!opening;
        bool workerLive=connected&&!closing&&!previewOnly&&workerReady.Task.IsCompletedSuccessfully&&writer!=null;
        bool awaitingSignIn=connected&&!closing&&!previewOnly&&!loginCompleted.Task.IsCompletedSuccessfully&&!workerAuthenticated;
        bool canAct=!closing&&!previewOnly&&connected&&(workerLive||awaitingSignIn||takeover||awaitingHuman);
        controlToggle.Visible=canAct;
        controlToggle.Enabled=canAct&&state!="pausing";
        if(takeover){
            controlToggle.Text=UiText.ResumeHosting;
            controlToggle.AccessibleName=UiText.ResumeHosting;
            windowHints.SetToolTip(controlToggle,UiText.HintResumeHosting);
        } else if(awaitingHuman){
            controlToggle.Text=UiText.TakeOver;
            controlToggle.AccessibleName=UiText.TakeOver;
            windowHints.SetToolTip(controlToggle,UiText.HintAwaitingHuman);
        } else {
            controlToggle.Text=UiText.TakeOver;
            controlToggle.AccessibleName=UiText.TakeOver;
            windowHints.SetToolTip(controlToggle,UiText.HintTakeOver);
        }
        int btnH=Math.Max(26,windowSize.Height);
        int textW=TextRenderer.MeasureText(controlToggle.Text,controlToggle.Font,Size.Empty,TextFormatFlags.SingleLine|TextFormatFlags.NoPadding).Width;
        controlToggle.Size=new Size(textW+Math.Max(24,btnH),btnH);
        controlToggle.Invalidate();
        if(view!=null)view.AllowUserInput=takeover;
        Program.Emit(new{ @event="state",state=Snapshot()});
    }
    void Error(string message){lastError=message;state="error";paused=true;UpdateState();if(view==null)notice.Text=UiText.NoticeUnavailable(UiText.Failure(message));}
    void StartupEvent(string stage,uint? session=null,string? marker=null)=>Program.Emit(new{@event="startup_isolation",instance_id=instance,stage,windows_session_id=session,marker,timestamp=DateTime.UtcNow.ToString("O")});
    void PrepareStartupMarkers()
    {
        if(startupMarkersReady.Task.IsCompleted){startupTimer.Stop();return;}
        try {
            startupCancellation.Token.ThrowIfCancellationRequested();
            if(closing||File.Exists(Path.Combine(AppContext.BaseDirectory,"safety-hold.json")))throw new InvalidOperationException("会话启动已被拦截。");
            // Markers must land before the shell starts, so this stage resolves the
            // newly created session without yet requiring a completed logon.
            bool resolved=TryResolveCached(out uint sid,out string pending);
            // A slow or failed child-session creation must be observable rather than
            // inferred, so the wait reason is recorded once per second.
            if(!resolved) {
                if(DateTime.UtcNow-lastSessionWaitNotice>TimeSpan.FromSeconds(1)) {
                    lastSessionWaitNotice=DateTime.UtcNow;
                    string live;try{live=string.Join(",",LiveSnapshot().OrderBy(id=>id));}catch(Exception e){live="enumerate_failed:"+e.Message;}
                    uint? reported=ChildSessionQuery.ReportedChild(out uint value)?value:null;
                    Program.Emit(new{@event="startup_isolation",instance_id=instance,stage="session_wait",windows_session_id=(uint?)null,marker=(string?)null,pending,live_sessions=live,reported_child=reported,timestamp=DateTime.UtcNow.ToString("O")});
                }
                return;
            }
            // The target must stay live and stay the one this connection created;
            // a stale or replaced id aborts marker creation instead of mis-marking.
            ExplorerStartupMarker.Prepare((uint)parentSession,sid,()=>LiveCached(sid)&&TryResolveCached(out uint again,out _)&&again==sid?sid:uint.MaxValue,(target,name)=>{
                if(File.Exists(Path.Combine(AppContext.BaseDirectory,"safety-hold.json")))throw new InvalidOperationException("启动标记已被安全拦截。");
                ExplorerStartupMarker.CreateRegistryMarker(target,name);StartupEvent("marker_created",target,name);
            },startupCancellation.Token);
            childSession=sid;startupTimer.Stop();startupMarkersReady.TrySetResult(true);
        }catch(Exception e){startupTimer.Stop();startupMarkersReady.TrySetException(e);startupCancellation.Cancel();Error("未完成子会话启动隔离："+e.Message);}
    }
    void Poll()
    {
        if(view==null||closing||sessionInvalidated)return;
        try {
            int value=(int)((dynamic)view.Client).Connected;
            RefreshLiveSessions();
            if(workerIdentity!=null&&!LiveCached(workerIdentity.Session)) {sessionInvalidated=true;connected=false;takeover=false;Error("子会话已结束，正在清理；下次观察将重新连接。");_=Shutdown(recoverable:true);return;}
            if(value==1&&!connected){connected=true;UpdateState();}
            if(connected&&childSession==uint.MaxValue&&TryResolveCached(out uint later,out _)){childSession=later;UpdateState();}
            if(connected&&loginCompleted.Task.IsCompletedSuccessfully&&startupMarkersReady.Task.IsCompletedSuccessfully&&childSession!=uint.MaxValue&&!bootstrapStarted&&!workerAuthenticated&&!workerReady.Task.IsCompleted){bootstrapStarted=true;bootstrapTask=BootstrapWorker();}
            if(connected&&value==0){connected=false;paused=true;state="disconnected";lastError="任务桌面连接已断开；没有切换到主桌面。";_=CancelWorker();UpdateState();}
        }catch(Exception e){Error("RDP 状态读取失败："+e.Message);}
    }
    async Task BootstrapWorker()
    {
        bootstrapCleanupConfirmed=false;
        try {
            // Session queries and Task Scheduler COM calls must not run on the UI
            // thread: they can block for about a minute during session creation and
            // would freeze the RDP control's own startup sequence.
            await Task.Run(()=>ChildSessionTask.Start(childSession,configPath,workerReady.Task,startupCancellation.Token,LiveCached,(stage,detail)=>{
                // Worker launch stages are surfaced so a failure identifies its step
                // instead of collapsing into one opaque message.
                StartupEvent(stage,childSession);Program.Emit(new{@event="worker_launch",instance_id=instance,stage,detail,windows_session_id=childSession,timestamp=DateTime.UtcNow.ToString("O")});
            },confirmed=>bootstrapCleanupConfirmed=confirmed));
        }catch(Exception e){
            try{File.WriteAllText(configPath+".launch-diagnostic",e.ToString());}catch{}
            workerReady.TrySetException(e);
            if(!closing)Error("执行工具启动失败："+e.Message);
        }
    }
    async Task<JsonObject> Open(bool prepare,bool windowsLogin=false)
    {
        if(closing||lifetime.IsCancellationRequested||startupCancellation.IsCancellationRequested)return Program.Fail("task_desktop_closed","任务窗口已停止连接，请重新打开窗口。");
        if(!startupGate.Wait(0))return Program.Fail("task_desktop_connecting","任务桌面正在连接，请稍后观察状态。");
        opening=true;UpdateState();
        try{return await OpenCore(prepare,windowsLogin);}
        finally{opening=false;startupGate.Release();if(!IsDisposed)UpdateState();}
    }
    // Resolve the Windows credential this connection will present. Returns a null
    // failure on success; the caller owns the returned WindowsLogin and must
    // dispose it. Kept separate from the RDP sequence because human entry can
    // stay open for minutes and has its own cancellation and recovery rules.
    async Task<(WindowsLogin? Login,JsonObject? Failure)> AcquireCredential()
    {
        WindowsLogin? credential=null;
        try {
            credential=new WindowsLoginStore().Read();
            if(credential!=null)await Task.Run(credential.ValidateCurrentUser);
            else if(windowsLoginRequested){
                state="login_settings";lastError="请在本机登录设置窗口完成首次设置，勾选记住后可自动连接。";UpdateState();
                using var dialog=new LoginSettingsDialog();
                if(dialog.ShowDialog(this)!=DialogResult.OK)return (null,Program.Fail("task_desktop_login_cancelled","已取消首次登录设置，未创建 Windows 会话。"));
                credential=dialog.Login;
            }
        }catch(Exception e){
            credential?.Dispose();
            // A saved login that Windows now rejects (expired or changed password)
            // must stay recoverable: drop the unusable entry and open the same
            // settings form the user would otherwise have to discover in a
            // right-click menu, instead of dead-ending on a bare error.
            string message=e.Message;
            try{new WindowsLoginStore().Delete();message+="\n\n已清除无法使用的保存登录，请重新填写 Windows 密码。";}
            catch(Exception clearFailure){message+="\n\n保存的登录信息也无法清除："+clearFailure.Message;return (null,Program.Fail("task_desktop_login_unavailable",message));}
            state="login_settings";lastError=message;UpdateState();
            using var retryDialog=new LoginSettingsDialog();
            if(retryDialog.ShowDialog(this)!=DialogResult.OK)return (null,Program.Fail("task_desktop_login_unavailable",message+"\n\n已取消重新设置，未创建 Windows 会话。"));
            credential=retryDialog.Login;
            try{if(credential!=null)await Task.Run(credential.ValidateCurrentUser);}
            catch(Exception retryFailure){credential?.Dispose();Error(retryFailure.Message);return (null,Program.Fail("task_desktop_login_unavailable",retryFailure.Message));}
        }
        return (credential,null);
    }
    async Task<JsonObject> OpenCore(bool prepare,bool windowsLogin)
    {
        Show(); if(WindowState==FormWindowState.Minimized)WindowState=FormWindowState.Normal;
        if(previewOnly)return Program.Fail("task_desktop_preview_only","当前窗口仅供预览，不建立 Windows 会话。");
        windowsLoginRequested|=windowsLogin;
        if(File.Exists(Path.Combine(AppContext.BaseDirectory,"safety-hold.json"))) {
            const string reason="独立桌面测试暂时停用：已观察到新会话触发 Windows 修复应用包并关闭主桌面的 ChatGPT。启动隔离修复并验证之前，不再创建或注销会话。";
            Error(reason);return Program.Fail("task_desktop_safety_hold",reason);
        }
        if(workerReady.Task.IsCompletedSuccessfully)return Snapshot();
        // Keep the original ownership baseline for this connection, including
        // after worker startup fails. A second login must not adopt it as old.
        if(view!=null||connected||connectionRequested)return Program.Fail("task_desktop_occupied","当前窗口已有连接，请使用「重试工具」或结束后重新连接。");
        if(!Native.WTSIsChildSessionsEnabled(out bool enabled))return Program.Fail("task_desktop_detection_failed","无法读取 Windows 子会话配置，错误 "+Marshal.GetLastWin32Error());
        if(!enabled) {
            if(!prepare&&!windowsLogin){state="needs_preparation";lastError="Windows 子会话功能尚未启用，请先完成首次设置。";notice.Text=lastError;UpdateState();return Snapshot();}
            state="preparing";lastError="首次启用独立桌面，请完成 Windows 的系统授权。";UpdateState();
            try{await Native.EnableChildSessions(startupCancellation.Token);}catch(Exception e){return Program.Fail("task_desktop_preparation_failed",e.Message);}
        }
        if(!File.Exists(helperPath))return Program.Fail("task_desktop_helper_missing","缺少任务桌面执行工具。");
        var (credential,loginFailure)=await AcquireCredential();
        if(loginFailure!=null)return loginFailure;
        bool usedSavedCredential=credential!=null;
        int? disconnectReason=null;
        using var loginLifetime=credential;
        if(closing||lifetime.IsCancellationRequested||startupCancellation.IsCancellationRequested)return Program.Fail("task_desktop_closed","连接已取消，未创建 Windows 会话。");
        // Capture ownership after human setup, which can remain open for minutes.
        // A child created by another program during setup must be pre-existing.
        try{sessionBaseline=await Task.Run(()=>ChildSessionQuery.LiveSessions());}
        catch(Exception e){return Program.Fail("task_desktop_detection_failed","无法枚举 Windows 会话，未建立连接："+e.Message);}
        if(closing||lifetime.IsCancellationRequested||startupCancellation.IsCancellationRequested)return Program.Fail("task_desktop_closed","连接已取消，未创建 Windows 会话。");
        uint? reportedExisting=ChildSessionQuery.ReportedChild(out uint existing)?existing:null;
        if(reportedExisting.HasValue&&reportedExisting.Value!=uint.MaxValue&&sessionBaseline.Contains(reportedExisting.Value))
            return Program.Fail("task_desktop_occupied","已有活动子会话，请结束现有会话后连接。");
        state="connecting";lastError="正在建立 Windows 子会话，等待独立执行工具握手…";connectStarted=DateTime.UtcNow;UpdateState();
        try {
            Directory.CreateDirectory(Path.GetDirectoryName(configPath)!);
            var hostIdentity=ProcessIdentity.Capture((uint)Environment.ProcessId);
            File.WriteAllText(configPath,new JsonObject(){["pipe"]=pipeName,["token"]=token,["helper"]=helperPath,["parent_session"]=parentSession,["host_pid"]=Environment.ProcessId,["host_created"]=hostIdentity.Created,["instance_id"]=instance}.ToJsonString(),new UTF8Encoding(false));
            // Grant the user SID alone rather than relying on the token's default owner,
            // which is BUILTIN\Administrators for an elevated host.
            var user=System.Security.Principal.WindowsIdentity.GetCurrent().User!;
            var security=new PipeSecurity();security.SetOwner(user);security.SetAccessRuleProtection(true,false);
            security.AddAccessRule(new PipeAccessRule(user,PipeAccessRights.FullControl,System.Security.AccessControl.AccessControlType.Allow));
            pipe=NamedPipeServerStreamAcl.Create(pipeName,PipeDirection.InOut,1,PipeTransmissionMode.Byte,PipeOptions.Asynchronous,0,0,security);
            acceptWorkerTask=AcceptWorker();
            view=new RdpView(){Dock=DockStyle.Fill};view.UserActivity=()=>{lastManualInput=Environment.TickCount64;TouchActivity();};ConfigureManualInput(); ((System.ComponentModel.ISupportInitialize)view).BeginInit();canvas.Controls.Add(view);((System.ComponentModel.ISupportInitialize)view).EndInit();notice.Visible=false;view.BringToFront();view.CreateControl();
            // Match the child desktop to the user's own: same pixel size and same
            // scale factor. A 100% child session renders every window smaller than
            // the user's 125% desktop, which makes AI-driven UI work land on
            // different pixels than the human sees. DesktopScaleFactor is a
            // VT_UI4-only property, so an Int32 VARIANT is rejected.
            var (desktopWidth,desktopHeight)=Native.PrimaryDesktopSize();
            uint desktopScale=Native.DesktopScalePercent(Handle);
            dynamic client=view.Client; client.Server="localhost";client.DesktopWidth=desktopWidth;client.DesktopHeight=desktopHeight;client.ColorDepth=32;
            var rdpEvents=new Guid("336D5562-EFA8-482E-8CB3-C5C0FC7A7DB6");
            ComEventsHelper.Combine(view.Client,rdpEvents,1,new Action(()=>StartupEvent("connecting")));
            ComEventsHelper.Combine(view.Client,rdpEvents,2,new Action(()=>{StartupEvent("connected");rdpConnected.TrySetResult(true);startupTimer.Start();PrepareStartupMarkers();}));
            ComEventsHelper.Combine(view.Client,rdpEvents,22,new Action<int>(code=>Program.Emit(new{@event="rdp_logon",instance_id=instance,error_code=code,timestamp=DateTime.UtcNow.ToString("O")})));
            ComEventsHelper.Combine(view.Client,rdpEvents,10,new Action<int>(code=>Program.Emit(new{@event="rdp_fatal",instance_id=instance,error_code=code,timestamp=DateTime.UtcNow.ToString("O")})));
            // The session becomes enumerable only after logon begins, so this event
            // is the last chance to write markers before the shell's StartupTask runs.
            // Markers are attempted synchronously here rather than aborting on order.
            ComEventsHelper.Combine(view.Client,rdpEvents,3,new Action(()=>{PrepareStartupMarkers();StartupEvent("login_complete",childSession==uint.MaxValue?null:childSession);if(startupMarkersReady.Task.IsCompletedSuccessfully)loginCompleted.TrySetResult(true);if(!startupMarkersReady.Task.IsCompletedSuccessfully){startupTimer.Stop();startupCancellation.Cancel();startupMarkersReady.TrySetException(new InvalidOperationException("Windows 登录先于启动隔离完成，已拒绝继续启动工具。"));Error("启动隔离时序未验证成功，已停止任务。");}}));
            ComEventsHelper.Combine(view.Client,rdpEvents,4,new Action<int>(reason=>{if(!closing){disconnectReason=reason;bool needsInitialLogin=!connected&&!windowsLoginRequested&&!usedSavedCredential&&reason==2055;connected=false;paused=true;takeover=false;var error=new IOException(needsInitialLogin?"尚未保存本机登录信息，需要完成首次 Windows 登录设置（RDP 原因 2055）。":"RDP 已断开，原因 "+reason+"；需要检查本机子会话和 Windows 登录条件。");rdpConnected.TrySetException(error);startupMarkersReady.TrySetException(error);workerReady.TrySetException(error);startupCancellation.Cancel();startupTimer.Stop();_=CancelWorker();Error(error.Message);}}));
            object yes=true;var extended=(Native.ExtendedSettings)view.Client;extended.SetProperty("ConnectToChildSession",ref yes);
            // Scaling must be set before Connect(); the property is a VARIANT whose
            // only accepted type is VT_UI4. A failure is not fatal: the session still
            // works at 100%, it just will not match the main desktop.
            bool scaleApplied=false;
            try { object scaleValue=desktopScale; extended.SetProperty("DesktopScaleFactor",ref scaleValue); scaleApplied=true; }
            catch(Exception scaleError) { StartupEvent("desktop_scale_failed",null,desktopScale+"%:"+scaleError.Message); }
            StartupEvent("desktop_geometry",null,desktopWidth+"x"+desktopHeight+"@"+desktopScale+"%"+(scaleApplied?"":" (scale rejected)"));
            extended.GetProperty("ConnectToChildSession",out object childMode);
            if(childMode is not bool configuredChild||!configuredChild)throw new InvalidOperationException("RDP 控件没有启用子会话连接，已拒绝普通远程连接。");
            RdpCredentials.ConfigureChildSession(view.Client,windowsLoginRequested);
            if(credential!=null){RdpCredentials.ApplyLogin(view.Client,credential);credential.Dispose();}
            dynamic advanced=client.AdvancedSettings9; advanced.SmartSizing=true;advanced.EnableCredSspSupport=true;advanced.RedirectClipboard=false;advanced.RedirectDrives=false;advanced.allowBackgroundInput=0;
            // Let Windows finish the child logon normally. The authenticated
            // worker starts separately through RunEx after logon, not as a shell.
            client.SecuredSettings2.KeyboardHookMode=1;
            client.AdvancedSettings2.EnableWindowsKey=1;
            if(windowsLoginRequested){state="awaiting_windows_login";lastError="正在使用 Windows 当前登录状态连接；如系统要求登录，请在系统窗口完成。";UpdateState();StartupEvent("windows_login_requested");}
            connectionRequested=true;client.Connect();
            using var startupWait=CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token,startupCancellation.Token);
            // Child-session creation was observed to take up to 60s on this host, so the
            // budget tolerates a slow session while the login-before-marker rule below
            // still aborts rather than starting a worker without startup isolation.
            // Human credential entry has no connection timer; closing this owned
            // window cancels it. Apply the startup budget only after RDP connects.
            if(windowsLoginRequested)await rdpConnected.Task.WaitAsync(startupWait.Token);
            else await rdpConnected.Task.WaitAsync(TimeSpan.FromSeconds(30),startupWait.Token);
            startupWait.CancelAfter(TimeSpan.FromSeconds(150));
            await startupMarkersReady.Task.WaitAsync(TimeSpan.FromSeconds(110),startupWait.Token);
            // Some Windows logon methods show the sign-in page inside RDP.
            // Human sign-in is not a worker startup timeout.
            await loginCompleted.Task.WaitAsync(windowsLoginRequested?startupCancellation.Token:startupWait.Token);
            // After logon the launcher owns the bounded worker attempt. Do not
            // return a separate timeout while that same attempt can still succeed.
            await workerReady.Task.WaitAsync(startupCancellation.Token);
            if(closing||!connected)throw new OperationCanceledException("任务窗口已停止。");
            return Snapshot();
        }catch(Exception e){string reason=startupMarkersReady.Task.Exception?.GetBaseException().Message??(e is OperationCanceledException?"任务桌面启动已取消。":e.Message);
            bool needsInitialLogin=!connected&&!windowsLoginRequested&&!usedSavedCredential&&disconnectReason==2055;
            // A worker failure after Windows has logged on need not discard the
            // user's authenticated desktop. Keep it paused for an explicit retry.
            if(!(connected&&loginCompleted.Task.IsCompletedSuccessfully&&startupMarkersReady.Task.IsCompletedSuccessfully&&!startupCancellation.IsCancellationRequested&&!closing)){
                startupCancellation.Cancel();startupTimer.Stop();try{if(view!=null)((dynamic)view.Client).Disconnect();}catch{}
            }
            Error(reason);return Program.Fail(needsInitialLogin?"task_desktop_login_required":"task_desktop_connection_failed",reason);
        }
    }
    bool CanRetryWorker()=>connected&&!closing&&!workerAuthenticated&&writer==null&&pipe is {IsConnected:false}&&acceptWorkerTask is {IsCompleted:false}&&bootstrapTask is {IsCompleted:true}&&bootstrapCleanupConfirmed&&workerReady.Task.IsFaulted&&!startupCancellation.IsCancellationRequested;
    async Task<JsonObject> RetryWorker(){
        if(File.Exists(Path.Combine(AppContext.BaseDirectory,"safety-hold.json")))return Program.Fail("task_desktop_safety_hold","独立桌面启动已被拦截。");
        if(!CanRetryWorker()||!LiveCached(childSession)||!ChildSessionQuery.ReportedChild(out uint reported)||reported!=childSession)return Program.Fail("task_desktop_retry_unavailable","当前连接不能安全重试执行工具。");
        if(!startupGate.Wait(0))return Program.Fail("task_desktop_connecting","执行工具正在连接。");
        opening=true;paused=true;takeover=false;workerReady=new(TaskCreationOptions.RunContinuationsAsynchronously);state="connecting";lastError="正在重试任务工具；保留当前 Windows 登录。";UpdateState();
        // Observe the launcher's one bounded attempt to its actual conclusion.
        // A separate 35s waiter must not abandon an attempt that can still accept
        // a worker later and leave the visible state frozen at an old error.
        try{bootstrapTask=BootstrapWorker();await workerReady.Task.WaitAsync(startupCancellation.Token);if(closing||!connected)throw new OperationCanceledException("任务窗口已停止。");return Snapshot();}
        catch(Exception e){Error(e.Message);return Program.Fail("task_desktop_worker_unavailable",e.Message);}
        finally{opening=false;startupGate.Release();UpdateState();}
    }
    async Task AcceptWorker()
    {
        try {
            await pipe!.WaitForConnectionAsync(lifetime.Token);
            var reader=new StreamReader(pipe,Encoding.UTF8,false,65536,true);writer=new StreamWriter(pipe,new UTF8Encoding(false),65536,true){AutoFlush=true};
            string? first=await reader.ReadLineAsync(lifetime.Token);var hello=JsonNode.Parse(first??"")!.AsObject();
            uint sid=hello["windows_session_id"]!.GetValue<uint>();
            if(hello["token"]?.GetValue<string>()!=token||!LiveCached(sid)||sid!=childSession||sid==(uint)parentSession||sid==0||sid==uint.MaxValue)throw new InvalidOperationException("子会话身份校验失败。");
            workerIdentity=PipeIdentity.Client(pipe,hello["pid"]!.GetValue<uint>(),sid,Environment.ProcessPath!);
            if(workerIdentity.User!=ProcessIdentity.Capture((uint)Environment.ProcessId).User)throw new InvalidOperationException("执行工具用户身份不匹配。");
            await startupMarkersReady.Task.WaitAsync(TimeSpan.FromSeconds(10),startupCancellation.Token);
            if(sid!=childSession||!LiveCached(sid))throw new InvalidOperationException("执行工具不属于已准备的目标子会话。");
            startupCancellation.Token.ThrowIfCancellationRequested();
            if(closing||File.Exists(Path.Combine(AppContext.BaseDirectory,"safety-hold.json")))throw new InvalidOperationException("执行工具启动已被拦截。");
            childSession=sid;workerAuthenticated=true;
            await writer.WriteLineAsync(new JsonObject(){["event"]="authenticated",["instance_id"]=instance}.ToJsonString());
            var readyLine=await reader.ReadLineAsync(lifetime.Token).AsTask().WaitAsync(TimeSpan.FromSeconds(20));
            var ready=JsonNode.Parse(readyLine??"")!.AsObject();
            if(ready["event"]?.ToString()!="ready")throw new InvalidDataException("执行工具未完成启动自检。");
            startupCancellation.Token.ThrowIfCancellationRequested();
            if(closing||!connected||!LiveCached(sid)||File.Exists(Path.Combine(AppContext.BaseDirectory,"safety-hold.json")))throw new InvalidOperationException("任务窗口已停止，拒绝执行工具就绪。");
            if(!workerReady.TrySetResult(true))throw new InvalidOperationException("本次工具启动已经结束，拒绝迟到的就绪消息。");
            TouchActivity();
            paused=false;takeover=false;state="ready";lastError="";UpdateState();
            StartupEvent("worker_ready",sid);
            while(!lifetime.IsCancellationRequested) {
                var line=await reader.ReadLineAsync(lifetime.Token);if(line==null)break;if(line.Length>8*1024*1024)throw new InvalidDataException("执行工具响应过大。");
                var response=JsonNode.Parse(line)!.AsObject();var key=response["id"]?.ToString()??"";
                TaskCompletionSource<JsonObject>? t;lock(pending){pending.Remove(key,out t);}t?.TrySetResult(response["result"]?.AsObject()??Program.Fail("task_desktop_protocol_error","执行工具返回无效结果。"));
            }
            throw new IOException("子会话执行工具已断开。");
        }catch(Exception e) {
            writer=null;workerReady.TrySetException(e);lock(pending){foreach(var p in pending.Values)p.TrySetException(e);pending.Clear();}
            if(!closing){Error(e.Message);}
        }
    }
    async Task<JsonObject> SendWorker(string command,JsonObject? request=null)
    {
        if(writer==null||!workerReady.Task.IsCompletedSuccessfully)return Program.Fail("task_desktop_worker_unavailable","独立执行工具尚未就绪。");
        string id=Guid.NewGuid().ToString();var completion=new TaskCompletionSource<JsonObject>(TaskCreationOptions.RunContinuationsAsynchronously);
        lock(pending)pending[id]=completion;
        try {
            await pipeWrite.WaitAsync(lifetime.Token);
            try{await writer.WriteLineAsync(new JsonObject(){["id"]=id,["command"]=command,["request"]=request?.DeepClone()}.ToJsonString());}finally{pipeWrite.Release();}
            return await completion.Task.WaitAsync(TimeSpan.FromSeconds(210),lifetime.Token);
        }finally{lock(pending)pending.Remove(id);}
    }
    async Task<JsonObject> CancelWorker(){
        if(writer==null)return Program.Fail("task_desktop_worker_unavailable","无法确认独立执行工具已停止。",workerReady.Task.IsCompletedSuccessfully);
        try{return await SendWorker("pause").WaitAsync(TimeSpan.FromSeconds(3));}
        catch(Exception e){return Program.Fail("task_desktop_stop_unconfirmed","停止执行工具未获确认："+e.Message,true);}
    }
    async Task<JsonObject> Pause(bool manual){
        long version=++manualInputVersion;
        // Before a worker is authenticated there is no agent input to cancel.
        // Allow the human to complete Windows' own login UI inside this RDP view.
        if(manual&&connected&&!workerAuthenticated&&writer==null&&view!=null&&!closing&&!startupCancellation.IsCancellationRequested&&!File.Exists(Path.Combine(AppContext.BaseDirectory,"safety-hold.json"))) {
            paused=true;takeover=true;state=loginCompleted.Task.IsCompletedSuccessfully?"takeover":"awaiting_login";lastError="";UpdateState();return Snapshot();
        }
        if(!workerReady.Task.IsCompletedSuccessfully)startupCancellation.Cancel();
        paused=true;takeover=false;state="pausing";UpdateState();
        var stopped=await CancelWorker();
        if(closing||version!=manualInputVersion)return Program.Fail("task_desktop_control_changed","控制状态已改变，请重新观察。");
        if(stopped["ok"]?.GetValue<bool>()!=true){Error(stopped["message"]?.ToString()??"停止执行工具未获确认。");return stopped;}
        takeover=manual;if(manual)awaitingHuman=false;state=manual?"takeover":"ready";lastError="";UpdateState();return Snapshot();
    }
    async Task<JsonObject> Resume(){
        if(closing||startupCancellation.IsCancellationRequested)return Program.Fail("task_desktop_closed","任务窗口正在结束，拒绝恢复操作。");
        if(writer==null||!connected||sessionInvalidated||workerIdentity==null||File.Exists(Path.Combine(AppContext.BaseDirectory,"safety-hold.json")))return Program.Fail("task_desktop_worker_unavailable","执行工具未就绪、已断开或启动已被拦截。");
        if(!LiveCached(workerIdentity.Session))return Program.Fail("task_desktop_session_changed","目标子会话已改变。");
        long version=++manualInputVersion;paused=true;takeover=false;awaitingHuman=false;if(view!=null)view.AllowUserInput=false;
        var r=await SendWorker("resume");
        if(r["ok"]?.GetValue<bool>()!=true)return r;
        if(closing||version!=manualInputVersion||view?.HasHeldUserInput==true)return Program.Fail("task_desktop_control_changed","手动操作或控制状态已改变，未交还 AI。");
        TouchActivity();
        paused=false;takeover=false;awaitingHuman=false;state="ready";lastError="";UpdateState();return Snapshot();
    }
    void WatchdogTick()
    {
        if(Interlocked.CompareExchange(ref watchdogInFlight,1,0)!=0)return;
        try {
            if(closing||shutdownComplete||previewOnly||lifetime.IsCancellationRequested||Volatile.Read(ref shutdownGate)!=0)return;
            uint sid=childSession;
            if(sid==uint.MaxValue||!connected)return;
            if(!remoteWatchdogDisabled) {
                try {
                    var snapshot=SessionProbe.Snapshot();
                    var decision=SessionWatchdog.EvaluateRemoteExposure(snapshot,sid);
                    if(decision.ShouldYield) {
                        int hits=Interlocked.Increment(ref consecutiveRemoteExposureHits);
                        if(SessionWatchdog.ShouldYieldAfterStreak(hits)) {
                            MarshalAutoShutdown("remote_yield",decision.Reason,decision.Streamers,null);
                            return;
                        }
                    } else {
                        Interlocked.Exchange(ref consecutiveRemoteExposureHits,0);
                    }
                } catch { }
            }
            if(idleTimeoutSeconds>0) {
                long nowMs=Environment.TickCount64;
                long lastMs=Interlocked.Read(ref lastActivityMs);
                if(SessionWatchdog.ShouldReclaimIdle(nowMs,lastMs,idleTimeoutSeconds,takeover,awaitingHuman,Volatile.Read(ref activeExecutions)>0,opening))
                    MarshalAutoShutdown("idle_closed",null,null,SessionWatchdog.IdleSeconds(nowMs,lastMs));
            }
        } finally {
            Interlocked.Exchange(ref watchdogInFlight,0);
        }
    }
    void MarshalAutoShutdown(string eventName,string? reason,JsonArray? streamers,long? idleSeconds)
    {
        if(closing||shutdownComplete||IsDisposed||!IsHandleCreated||Volatile.Read(ref shutdownGate)!=0)return;
        try {
            BeginInvoke(new Action(async()=>{
                if(closing||shutdownComplete||Volatile.Read(ref shutdownGate)!=0)return;
                if(eventName=="idle_closed") {
                    long nowMs=Environment.TickCount64;
                    long lastMs=Interlocked.Read(ref lastActivityMs);
                    if(!SessionWatchdog.ShouldReclaimIdle(nowMs,lastMs,idleTimeoutSeconds,takeover,awaitingHuman,Volatile.Read(ref activeExecutions)>0,opening))return;
                    idleSeconds=SessionWatchdog.IdleSeconds(nowMs,lastMs);
                }
                if(Interlocked.CompareExchange(ref shutdownGate,1,0)!=0)return;
                if(eventName=="remote_yield")
                    Program.Emit(new{@event="remote_yield",instance_id=instance,reason=reason??"owned_session_exposed",streamers=streamers??new JsonArray()});
                else if(eventName=="idle_closed")
                    Program.Emit(new{@event="idle_closed",instance_id=instance,idle_seconds=idleSeconds??0});
                await Shutdown(recoverable:true);
            }));
        }catch(ObjectDisposedException){}
        catch(InvalidOperationException){}
    }
    async Task ReadCommands()
    {
        try {
            string? line;while((line=await Console.In.ReadLineAsync(lifetime.Token))!=null) {
                if(line.Length>8*1024*1024)break;
                JsonObject message;try{message=JsonNode.Parse(line)!.AsObject();}catch{continue;}
                BeginInvoke(new Action(()=>_=Dispatch(message)));
            }
        }catch(OperationCanceledException){}finally{if(!closing&&!IsDisposed)BeginInvoke(new Action(async()=>await Shutdown()));}
    }
    async Task Dispatch(JsonObject message)
    {
        string id=message["id"]?.ToString()??"",command=message["command"]?.ToString()??"";JsonObject result;
        if(command is not ("status" or "close"))TouchActivity();
        try {
            result=command switch {
                "status"=>Snapshot(),"preview"=>Snapshot(),"open"=>await Open(false),"login"=>await Open(false,true),"prepare"=>await Open(true),"retry"=>await RetryWorker(),
                "pause"=>await Pause(false),"takeover"=>await Pause(true),"hand_off"=>await HandOff(),"resume"=>await Resume(),
                "execute"=>await Execute(message["request"]?.AsObject()??new()),
                "preview_snapshot"=>CapturePreview(),
                "close"=>await CloseCommand(),_=>Program.Fail("task_desktop_unknown_command","不支持的窗口命令。")
            };
        }catch(Exception e){result=Program.Fail("task_desktop_command_failed",e.Message,command=="execute");}
        Program.Emit(new{id,result});
    }
    JsonObject CapturePreview(){
        string file=Path.Combine(Path.GetTempPath(),"win-pilot","task-preview-"+instance+".png");Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        using var bitmap=new Bitmap(Width,Height);bool printed;
        using(var graphics=Graphics.FromImage(bitmap)){var dc=graphics.GetHdc();try{printed=Native.PrintWindow(Handle,dc,2);}finally{graphics.ReleaseHdc(dc);}}
        if(!printed)DrawToBitmap(bitmap,new Rectangle(0,0,Width,Height));
        bitmap.Save(file,System.Drawing.Imaging.ImageFormat.Png);return new(){["ok"]=true,["path"]=file,["capture_method"]=printed?"print_window":"draw_to_bitmap"};
    }
    async Task<JsonObject> Execute(JsonObject request)
    {
        if(closing||startupCancellation.IsCancellationRequested)return Program.Fail("task_desktop_closed","任务窗口正在结束，拒绝新操作。");
        if(previewOnly)return Program.Fail("task_desktop_preview_only","当前窗口仅供预览，不执行电脑动作。");
        string action=request["action"]?.ToString()??"";
        if(action=="stop"){++manualInputVersion;var stopped=await SendWorker("stop",request);paused=true;takeover=false;awaitingHuman=false;state="ready";UpdateState();return stopped;}
        if(File.Exists(Path.Combine(AppContext.BaseDirectory,"safety-hold.json")))return Program.Fail("task_desktop_safety_hold","独立桌面操作已被安全拦截。");
        if(!connected||(paused&&Native.Mutation(action)))return Program.Fail("task_desktop_paused","任务桌面已暂停或断开，未执行操作。");
        if(workerIdentity==null||workerIdentity.Session!=childSession||!LiveCached(childSession)||childSession==(uint)parentSession)return Program.Fail("task_desktop_session_changed","目标子会话已改变。");
        TouchActivity();
        Interlocked.Increment(ref activeExecutions);
        activeStepText=FormatStepText(request);
        state="running";UpdateState();
        try{return await SendWorker("execute",request);}
        finally{Interlocked.Decrement(ref activeExecutions);TouchActivity();activeStepText="";if(state=="running"){state="ready";UpdateState();}}
    }
    static string FormatStepText(JsonObject request)
    {
        string action=request["action"]?.ToString()??"";
        string verb=action switch {
            "click"=>"点击","double_click"=>"双击","drag"=>"拖动","type_text" or "type"=>"输入",
            "press_key" or "keypress"=>"按键","set_value"=>"设值","scroll"=>"滚动",
            "launch_app"=>"启动","get_window_state"=>"读取窗口","elements"=>"读取元素",
            "screenshot"=>"截图","list_windows"=>"窗口列表","list_apps"=>"应用列表",
            "read_clipboard"=>"读剪贴板","write_clipboard"=>"写剪贴板","paste"=>"粘贴",
            "activate_window"=>"切换窗口","minimize_window"=>"最小化","close_window"=>"关闭窗口",
            "perform_secondary_action"=>"控件操作","batch"=>"批量",_=>action
        };
        string detail=action switch {
            "launch_app"=>request["app"]?.ToString()??"",
            "press_key" or "keypress"=>string.IsNullOrEmpty(request["modifiers"]?.ToString())?(request["key"]?.ToString()??""):$"{request["modifiers"]}+{request["key"]}",
            _=>""
        };
        if(detail.Length>18)detail=detail[..18]+"…";
        return string.IsNullOrEmpty(detail)?verb:$"{verb} {detail}";
    }
    Task<JsonObject> CloseCommand(){Interlocked.Exchange(ref shutdownGate,1);var result=Snapshot();startupCancellation.Cancel();paused=true;BeginInvoke(new Action(async()=>await Shutdown()));return Task.FromResult(result);}
    async Task Shutdown(bool recoverable=false)
    {
        if(closing)return;closing=true;Interlocked.Exchange(ref shutdownGate,1);watchdogTimer?.Dispose();watchdogTimer=null;startupCancellation.Cancel();startupTimer.Stop();timer.Stop();paused=true;
        await CancelWorker();if(writer!=null)try{await SendWorker("close").WaitAsync(TimeSpan.FromSeconds(1));}catch{}
        // End this control's connection before querying an initializing session:
        // WTS queries can otherwise wait for that same login to finish.
        try{if(connectionRequested&&view!=null)((dynamic)view.Client).Disconnect();}catch{}
        connected=false;
        bool cleanupConfirmed=!connectionRequested;
        // Never treat every new Windows session as ours. Only the single bound
        // child, absent from our baseline and logged on as this account, can be
        // logged off without an authenticated worker. An idle/preview window
        // never takes session ownership at all.
        var owned=new List<uint>();
        try{if(connectionRequested){
            var live=await Task.Run(()=>ChildSessionQuery.LiveSessions()).WaitAsync(TimeSpan.FromSeconds(6));
            var created=live.Where(id=>id!=0&&id!=(uint)parentSession&&!sessionBaseline.Contains(id)).ToArray();
            if(created.Length==0&&(childSession==uint.MaxValue||!live.Contains(childSession)))cleanupConfirmed=true;
            else {
                uint? reported=ChildSessionQuery.ReportedChild(out uint current)?current:null;
                string? accountSid=workerIdentity?.Session==childSession?workerIdentity.User:await Task.Run(()=>ChildSessionQuery.SessionUserSid(childSession,out string sid)?sid:null).WaitAsync(TimeSpan.FromSeconds(3));
                if(ChildSessionQuery.CanCleanup(live,sessionBaseline,(uint)parentSession,childSession,reported,accountSid,parentUserSid))owned.Add(childSession);
                else lastError="本次连接未取得可验证的会话归属；仅断开本窗口，没有注销其他会话。";
            }
        }}
        catch(Exception e){lastError="无法枚举会话以确认归属："+e.Message;}
        if(File.Exists(Path.Combine(AppContext.BaseDirectory,"safety-hold.json"))) {
            if(!cleanupConfirmed)lastError="安全拦截生效，未注销本次会话。";
        } else if(owned.Count>0)try {
            string scales=DisplayScale.Capture();
            foreach(uint id in owned) {
                // Re-verify the authenticated worker when there is one; otherwise the
                // baseline diff is the ownership evidence for this exact session.
                bool workerAlive=false;
                if(workerIdentity!=null&&workerIdentity.Session==id)try{using var process=Process.GetProcessById((int)workerIdentity.Pid);workerAlive=!process.HasExited;}catch(ArgumentException){}
                string? accountSid=workerAlive?ProcessIdentity.Verify(workerIdentity!.Pid,id,workerIdentity.Image,workerIdentity.Created).User:await Task.Run(()=>ChildSessionQuery.SessionUserSid(id,out string sid)?sid:null).WaitAsync(TimeSpan.FromSeconds(3));
                var live=await Task.Run(()=>ChildSessionQuery.LiveSessions()).WaitAsync(TimeSpan.FromSeconds(6));
                uint? reported=ChildSessionQuery.ReportedChild(out uint current)?current:null;
                if(!ChildSessionQuery.CanCleanup(live,sessionBaseline,(uint)parentSession,id,reported,accountSid,parentUserSid))throw new InvalidOperationException("Windows 父子会话关联或用户身份已改变，未执行注销。");
                if(!Native.WTSLogoffSession(IntPtr.Zero,id,false)){
                    int err=Marshal.GetLastWin32Error();
                    // 7022 (ERROR_CTX_WINSTATION_NOT_FOUND): session already logged off.
                    if(err!=7022)throw new System.ComponentModel.Win32Exception(err);
                }
            }
            DisplayScale.WatchDetached(scales);
            var deadline=DateTime.UtcNow.AddSeconds(35);
            do {
                var remaining=deadline-DateTime.UtcNow;
                if(remaining<=TimeSpan.Zero)break;
                var live=await Task.Run(()=>ChildSessionQuery.LiveSessions()).WaitAsync(remaining);
                lock(liveLock)liveSnapshot=live;
                if(owned.All(id=>!live.Contains(id))){cleanupConfirmed=true;break;}
                await Task.Delay(200);
            }while(DateTime.UtcNow<deadline);
            if(!cleanupConfirmed)lastError="子会话注销尚未确认；未自动重试。";
        }catch(Exception e){lastError="会话清理未获确认："+e.Message;}
        if(!cleanupConfirmed&&lastError.Length==0)lastError="未取得可验证的会话归属；没有自动注销会话。";
        lifetime.Cancel();pipe?.Dispose();
        try{if(view!=null&&connected)((dynamic)view.Client).Disconnect();}catch{}
        try{File.Delete(configPath);}catch{};view?.Dispose();
        Program.Emit(new{@event="closed",instance_id=instance,recoverable=recoverable&&cleanupConfirmed,result=cleanupConfirmed?new JsonObject(){["ok"]=true,["cleanup_confirmed"]=true}:Program.Fail("task_desktop_cleanup_unconfirmed",lastError,true)});
        shutdownComplete=true;
        Close();
    }
}

static class Worker
{
    // Tray clients that a Run key starts at logon and that never stream. UU's
    // streamer, GameViewerServer, is injected by its SYSTEM service instead; it
    // cannot be closed from here and is judged by its traffic in SessionProbe.
    static readonly string[] AutorunRemoteClients={"GameViewer"};

    internal static bool IsKnownChildSessionSystemAppErrorDialog(string className,string title)=>
        className=="#32770"&&
        title.Contains(@"SystemApps\MicrosoftWindows.Client.CBS",StringComparison.OrdinalIgnoreCase);

    static void DismissSystemAppStartupDialogs()
    {
        var cls=new StringBuilder(64);
        var title=new StringBuilder(512);
        Native.EnumWindows((hwnd,_)=>{
            if(!Native.IsWindowVisible(hwnd))return true;
            cls.Clear();title.Clear();
            if(Native.GetClassNameW(hwnd,cls,cls.Capacity)<=0)return true;
            if(Native.GetWindowTextW(hwnd,title,title.Capacity)<=0)return true;
            if(IsKnownChildSessionSystemAppErrorDialog(cls.ToString(),title.ToString()))
                Native.PostWindowMessage(hwnd,0x0010,IntPtr.Zero,IntPtr.Zero);
            return true;
        },IntPtr.Zero);
    }

    static void CloseAutorunRemoteClients(int session)
    {
        foreach(var name in AutorunRemoteClients)
            foreach(var process in Process.GetProcessesByName(name)) {
                try { if(process.SessionId==session)process.Kill(); } catch(Exception) { }
                finally { process.Dispose(); }
            }
        DismissSystemAppStartupDialogs();
    }

    public static async Task Run(string configPath)
    {
        if(File.Exists(Path.Combine(AppContext.BaseDirectory,"safety-hold.json")))throw new InvalidOperationException("独立桌面启动安全拦截生效，未启动任何程序。");
        var config=JsonNode.Parse(await File.ReadAllTextAsync(configPath))!.AsObject();int session=Process.GetCurrentProcess().SessionId;
        File.WriteAllText(configPath+".worker-entry",new JsonObject(){["stage"]="entry",["pid"]=Environment.ProcessId,["session"]=session,["parent_session"]=config["parent_session"]!.DeepClone(),["timestamp"]=DateTime.UtcNow.ToString("O")}.ToJsonString());
        if(session==config["parent_session"]!.GetValue<int>())throw new InvalidOperationException("执行程序被 Windows 启动到了宿主会话，已拒绝启动操控工具。");
        // No CurrentUserOnly: it compares the pipe owner with this token's default
        // owner, which differs between an elevated host and the highest-run-level
        // worker even for the same user. PipeIdentity.Server below pins the server
        // to the host's pid, creation time, image, session and user instead.
        using var pipe=new NamedPipeClientStream(".",config["pipe"]!.GetValue<string>(),PipeDirection.InOut,PipeOptions.Asynchronous);
        await pipe.ConnectAsync(30000);using var reader=new StreamReader(pipe,Encoding.UTF8,false,65536,true);using var writer=new StreamWriter(pipe,new UTF8Encoding(false),65536,true){AutoFlush=true};
        var server=PipeIdentity.Server(pipe,config["host_pid"]!.GetValue<uint>(),(uint)config["parent_session"]!.GetValue<int>(),Environment.ProcessPath!,config["host_created"]!.GetValue<long>());
        var self=ProcessIdentity.Capture((uint)Environment.ProcessId);
        if(server.User!=self.User)throw new InvalidOperationException("任务桌面宿主用户不匹配。");
        await writer.WriteLineAsync(new JsonObject(){["token"]=config["token"]!.DeepClone(),["windows_session_id"]=session,["pid"]=Environment.ProcessId}.ToJsonString());
        var auth=JsonNode.Parse(await reader.ReadLineAsync().WaitAsync(TimeSpan.FromSeconds(15))??"")!.AsObject();
        if(auth["event"]?.ToString()!="authenticated"||auth["instance_id"]?.ToString()!=config["instance_id"]?.ToString())throw new InvalidOperationException("任务桌面宿主未确认启动授权。");
        if(File.Exists(Path.Combine(AppContext.BaseDirectory,"safety-hold.json")))throw new InvalidOperationException("独立桌面启动安全拦截生效。");
        string nativeHelperPath=Path.GetFullPath(Path.Combine(AppContext.BaseDirectory,"..","native-helper","win-pilot-helper.exe"));
        bool useNativeHelper=Environment.GetEnvironmentVariable("WIN_PILOT_FORCE_PS_HELPER")!="1"&&File.Exists(nativeHelperPath);
        Process? nativeHelper=null;HelperProtocol? nativeProtocol=null;
        if(useNativeHelper){
            var npsi=new ProcessStartInfo(nativeHelperPath){UseShellExecute=false,CreateNoWindow=true,RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true,StandardOutputEncoding=Encoding.UTF8};
            npsi.ArgumentList.Add("--server");
            npsi.ArgumentList.Add("--parent-pid");
            npsi.ArgumentList.Add(Environment.ProcessId.ToString());
            nativeHelper=Process.Start(npsi)!;_=nativeHelper.StandardError.ReadToEndAsync();
            nativeProtocol=new HelperProtocol(nativeHelper.StandardInput,nativeHelper.StandardOutput);
        }
        Process? psHelper=null;HelperProtocol? psProtocol=null;
        HelperProtocol EnsurePsHelper(){
            if(psHelper!=null&&!psHelper.HasExited&&psProtocol!=null)return psProtocol;
            var psi=new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),"WindowsPowerShell","v1.0","powershell.exe")){UseShellExecute=false,CreateNoWindow=true,RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true,StandardOutputEncoding=Encoding.UTF8};
            foreach(string arg in new[]{"-NoProfile","-ExecutionPolicy","Bypass","-File",config["helper"]!.GetValue<string>(),"-Server"})psi.ArgumentList.Add(arg);
            psHelper=Process.Start(psi)!;_=psHelper.StandardError.ReadToEndAsync();
            psProtocol=new HelperProtocol(psHelper.StandardInput,psHelper.StandardOutput);
            return psProtocol;
        }
        if(!useNativeHelper)EnsurePsHelper();
        static bool CanNativeHandle(JsonObject req){
            string act=req["action"]?.ToString()??"";
            if(act is "list_apps" or "list_windows" or "get_window" or "list_displays" or "cursor_position" or "read_clipboard" or "activate_window" or "minimize_window" or "close_window")return true;
            if(act=="wait"&&req["wait_for"]==null)return true;
            if(act=="get_window_state"&&req["screenshot"] is JsonValue sv&&sv.TryGetValue<bool>(out bool sb)&&!sb&&req["include_text"] is JsonValue tv&&tv.TryGetValue<bool>(out bool tb)&&!tb)return true;
            if(act is "press_key" or "type_text" or "scroll"&&req["screenshot_id"]==null)return true;
            if(act is "perform_secondary_action" or "set_value" or "click"){
                string sid=req["snapshot_id"]?.ToString()??"";
                string eid=(req["element_id"]?.ToString()??"").Trim();
                bool hasElem=req["element"]!=null||req["element_index"]!=null||eid.Length>0;
                if(act=="click"&&!hasElem)return false;
                if(sid.StartsWith("rs-",StringComparison.Ordinal))return true;
                if(eid.Length>0&&sid.Length==0)return true;
            }
            return false;
        }
        // The child session logs on as this user, so HKCU\Run starts the user's
        // remote-control tray clients here too. Close this session's copies for as
        // long as the worker runs; the user's own session keeps its client.
        using var autorunSweep=new System.Threading.Timer(_=>CloseAutorunRemoteClients(session),null,0,2000);
        var gate=new SemaphoreSlim(1,1);var write=new SemaphoreSlim(1,1);string? activeCancel=null;bool paused=false,draining=false;var operations=new List<Task>();
        async Task Reply(string id,JsonObject result){await write.WaitAsync();try{await writer.WriteLineAsync(new JsonObject(){["id"]=id,["result"]=result}.ToJsonString());}finally{write.Release();}}
        async Task<JsonObject> StopAllHelpers(string id,JsonNode? controlSessionId){
            JsonObject? nativeRes=null,psRes=null;
            if(nativeHelper!=null&&!nativeHelper.HasExited&&nativeProtocol!=null){
                try{nativeRes=await nativeProtocol.Invoke(new(){["id"]=id+"-rs",["action"]="stop",["control_session_id"]=controlSessionId?.DeepClone()});}catch(Exception e){nativeRes=Program.Fail("task_desktop_helper_lost",e.Message);}
            }
            // Invariant I5: ALWAYS stop psHelper if it was lazily started, so held keys/buttons are guaranteed released!
            if(psHelper!=null&&!psHelper.HasExited&&psProtocol!=null){
                try{psRes=await psProtocol.Invoke(new(){["id"]=id+"-ps",["action"]="stop",["control_session_id"]=controlSessionId?.DeepClone()});}catch(Exception e){psRes=Program.Fail("task_desktop_helper_lost",e.Message);}
            }
            if(psRes!=null&&psRes["ok"]?.GetValue<bool>()!=true)return psRes;
            if(nativeRes!=null&&nativeRes["ok"]?.GetValue<bool>()!=true)return nativeRes;
            return psRes??nativeRes??new(){["ok"]=true,["action"]="stop"};
        }
        async Task<JsonObject> Invoke(JsonObject request) {
            string act=request["action"]?.ToString()??"";
            if(nativeHelper!=null&&!nativeHelper.HasExited&&nativeProtocol!=null&&CanNativeHandle(request)){
                try{
                    var nr=await nativeProtocol.Invoke(request);
                    if(nr["error_code"]?.ToString()!="unsupported_native_action")return nr;
                }catch{}
            }
            var proto=EnsurePsHelper();
            if(psHelper==null||psHelper.HasExited)return Program.Fail("task_desktop_helper_lost","原独立桌面执行工具已退出。");
            var psOut=await proto.Invoke(request);
            // Invariant I1: any mutation on psHelper invalidates nativeHelper's cached snapshot.
            if(Native.Mutation(act)&&nativeHelper!=null&&!nativeHelper.HasExited&&nativeProtocol!=null){
                try{await nativeProtocol.Invoke(new(){["id"]="clr-"+Guid.NewGuid(),["action"]="clear_snapshot"});}catch{}
            }
            return psOut;
        }
        async Task Handle(JsonObject msg) {
            string id=msg["id"]!.ToString(),command=msg["command"]!.ToString();
            if(command is "pause" or "stop" or "close") {paused=true;var cancel=activeCancel;if(cancel!=null)try{File.WriteAllText(cancel,"cancel");}catch{}}
            await gate.WaitAsync();
            try {
                JsonObject result;
                if(draining&&command is not ("close" or "stop" or "pause"))result=Program.Fail("task_desktop_closing","执行工具正在结束，拒绝新操作。");
                else if(command=="resume"){paused=false;result=new(){["ok"]=true};}
                else if(command is "pause" or "stop" or "close")result=await StopAllHelpers(id,msg["request"]?["control_session_id"]);
                else if(paused&&Native.Mutation(msg["request"]?["action"]?.ToString()??""))result=Program.Fail("task_desktop_paused","任务已暂停。");
                // HWND lookup must run inside the target session: the host has
                // a different window namespace, even for an identical number.
                // A closed window (!IsWindow) belongs to no session and must pass
                // through so close_window postconditions see window_not_found.
                else if(msg["request"]?["hwnd"] is JsonValue window&&Native.WindowBelongsToOtherSession(new IntPtr(window.GetValue<long>()),(uint)session))result=Program.Fail("task_desktop_wrong_window","窗口不属于独立任务桌面。");
                else {
                    var request=msg["request"]!.DeepClone().AsObject();request["id"]=id;
                    activeCancel=Path.Combine(Path.GetTempPath(),"win-pilot","task-cancel-"+Guid.NewGuid()+".signal");Directory.CreateDirectory(Path.GetDirectoryName(activeCancel)!);
                    request["cancellation_path"]=activeCancel;request["overlay"]=false;request["status_pill"]=false;
                    try{result=await Invoke(request);}finally{try{File.Delete(activeCancel);}catch{}activeCancel=null;}
                    result["desktop_environment"]="task";result["windows_session_id"]=session;
                }
                if(command=="close")draining=true;
                await Reply(id,result);
            }catch(Exception e){try{await Reply(id,Program.Fail("task_desktop_worker_error",e.Message,command=="execute"));}catch{}}
            finally{gate.Release();}
        }
        try {
            // Readiness means the real helper has answered, not just that the pipe connected.
            await DesktopReadiness.WaitAsync(()=>Invoke(new(){["id"]="bootstrap-"+Guid.NewGuid(),["action"]="list_displays"}).WaitAsync(TimeSpan.FromSeconds(15)));
            await writer.WriteLineAsync(new JsonObject(){["event"]="ready"}.ToJsonString());
            string? line;while((line=await reader.ReadLineAsync())!=null) {
                if(line.Length>8*1024*1024)break;var msg=JsonNode.Parse(line)!.AsObject();operations.RemoveAll(task=>task.IsCompleted);operations.Add(Handle(msg));
            }
            await Task.WhenAll(operations).WaitAsync(TimeSpan.FromSeconds(5));
        }finally {
            if(activeCancel!=null)try{File.WriteAllText(activeCancel,"cancel");}catch{}
            if(nativeHelper!=null)try{nativeHelper.StandardInput.Close();if(!nativeHelper.WaitForExit(1000))nativeHelper.Kill();}catch{}
            if(psHelper!=null)try{psHelper.StandardInput.Close();if(!psHelper.WaitForExit(1500))psHelper.Kill();}catch{}
        }
    }
}
