using System.Globalization;
using System.Text.Json.Nodes;

namespace WinPilotTaskDesktop;

/// <summary>
/// Pure decision helpers for real-time remote-control auto-yield and idle
/// auto-reclaim. Kept free of WinForms and Win32 P/Invoke so unit tests can
/// exercise every edge case without spawning sessions.
/// </summary>
static class SessionWatchdog
{
    internal const int DefaultIdleTimeoutSeconds = 300;
    internal const int WatchdogIntervalMs = 1000;
    internal const int RemoteExposureConfirmTicks = 3;

    /// <summary>
    /// Debounces transient 1-tick remote streamer spikes (for example, when
    /// GameViewerServer injects into a newly created child session and briefly
    /// probes UDP sockets). Only a sustained streak triggers remote_yield.
    /// </summary>
    internal static bool ShouldYieldAfterStreak(int consecutiveHits, int confirmTicks = RemoteExposureConfirmTicks) =>
        consecutiveHits >= Math.Max(1, confirmTicks);

    internal readonly record struct RemoteExposureDecision(bool ShouldYield, string Reason, JsonArray Streamers);

    /// <summary>
    /// Parses WIN_PILOT_TASK_DESKTOP_IDLE_SEC.
    /// Empty/unset/invalid falls back to DefaultIdleTimeoutSeconds (300s).
    /// Values &lt;= 0 disable idle auto-reclaim (returns 0).
    /// </summary>
    internal static int ParseIdleTimeoutSeconds(string? rawValue)
    {
        if (string.IsNullOrWhiteSpace(rawValue)) return DefaultIdleTimeoutSeconds;
        if (!int.TryParse(rawValue.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out int parsed))
            return DefaultIdleTimeoutSeconds;
        return parsed <= 0 ? 0 : parsed;
    }

    /// <summary>
    /// Parses WIN_PILOT_DISABLE_REMOTE_WATCHDOG.
    /// </summary>
    internal static bool IsRemoteWatchdogDisabled(string? rawValue)
    {
        if (string.IsNullOrWhiteSpace(rawValue)) return false;
        string trimmed = rawValue.Trim();
        return trimmed == "1" || string.Equals(trimmed, "true", StringComparison.OrdinalIgnoreCase);
    }

    internal static bool IsProfiledStreamer(string? name) =>
        string.Equals(name, "GameViewerServer", StringComparison.OrdinalIgnoreCase) ||
        string.Equals(name, "GameViewer", StringComparison.OrdinalIgnoreCase);

    static bool TryReadInt(JsonObject row, string key, out int value)
    {
        value = 0;
        if (row[key] is not JsonValue node) return false;
        if (node.TryGetValue<int>(out int intVal)) { value = intVal; return true; }
        if (node.TryGetValue<long>(out long longVal) && longVal is >= int.MinValue and <= int.MaxValue) { value = (int)longVal; return true; }
        return false;
    }

    static bool HasTrafficCounts(JsonObject row, out int nonHttps, out int udp)
    {
        nonHttps = 0;
        udp = 0;
        return TryReadInt(row, "established", out _) &&
               TryReadInt(row, "non_https", out nonHttps) &&
               TryReadInt(row, "udp", out udp);
    }

    /// <summary>
    /// Matches lib/remote-session-guard.js streamerAttached() rules:
    /// - GameViewerServer (case-insensitive): attached ONLY if traffic counts
    ///   are missing OR udp &gt; 1 || non_https &gt; 0 (never false-trigger on idle
    ///   udp &lt;= 1 &amp;&amp; non_https == 0).
    /// - GameViewer (tray client): never triggers.
    /// - Any other unprofiled streamer: counts as attached by presence.
    /// </summary>
    internal static bool IsStreamerAttached(JsonObject? row)
    {
        if (row is null) return false;
        string name = row["name"]?.GetValue<string>() ?? "";
        if (string.Equals(name, "GameViewer", StringComparison.OrdinalIgnoreCase))
            return false;
        if (string.Equals(name, "GameViewerServer", StringComparison.OrdinalIgnoreCase))
        {
            if (!HasTrafficCounts(row, out int nonHttps, out int udp)) return true;
            return udp > 1 || nonHttps > 0;
        }
        return true;
    }

    /// <summary>
    /// Evaluates a SessionProbe.Snapshot() payload to decide whether the owned
    /// child session must yield immediately to remote control.
    /// </summary>
    internal static RemoteExposureDecision EvaluateRemoteExposure(JsonObject? snapshot, uint? ownedChildSessionId = null)
    {
        if (snapshot is null) return new(false, "no_conflict", new JsonArray());
        if (snapshot["ok"] is JsonValue okNode && okNode.TryGetValue<bool>(out bool ok) && !ok)
            return new(false, "probe_failed", new JsonArray());

        uint? childId = ownedChildSessionId;
        if (!childId.HasValue && snapshot["child_session_id"] is JsonValue cidNode)
        {
            if (cidNode.TryGetValue<uint>(out uint uCid)) childId = uCid;
            else if (cidNode.TryGetValue<int>(out int iCid) && iCid >= 0) childId = (uint)iCid;
        }

        // 1. Streamers running directly inside the child session.
        var attached = new JsonArray();
        var seenPids = new HashSet<int>();
        if (snapshot["child_session_streamers"] is JsonArray childStreamers)
        {
            foreach (var item in childStreamers)
            {
                if (item is not JsonObject row) continue;
                if (!IsStreamerAttached(row)) continue;
                if (TryReadInt(row, "process_id", out int pid)) seenPids.Add(pid);
                attached.Add(row.DeepClone());
            }
        }
        // Fallback: if child_session_streamers was absent/empty while WTSGetChildSessionId
        // briefly returned null, still check remote_control_processes matching ownedChildSessionId.
        if (childId.HasValue && snapshot["remote_control_processes"] is JsonArray allStreamers)
        {
            foreach (var item in allStreamers)
            {
                if (item is not JsonObject row) continue;
                if (!TryReadInt(row, "session_id", out int sid) || sid < 0 || (uint)sid != childId.Value) continue;
                if (TryReadInt(row, "process_id", out int pid) && seenPids.Contains(pid)) continue;
                if (!IsStreamerAttached(row)) continue;
                if (TryReadInt(row, "process_id", out int addedPid)) seenPids.Add(addedPid);
                attached.Add(row.DeepClone());
            }
        }
        if (attached.Count > 0)
            return new(true, "owned_session_exposed", attached);

        // 2. A profiled streamer (e.g. GameViewerServer) actively serving another
        //    session means a remote viewer is attached and will be hijacked into
        //    or disrupted by our child session. Unprofiled products outside the
        //    child session are NOT judged by mere presence.
        if (snapshot["remote_control_processes"] is JsonArray remoteProcs)
        {
            var serving = new JsonArray();
            foreach (var item in remoteProcs)
            {
                if (item is not JsonObject row) continue;
                if (childId.HasValue && TryReadInt(row, "session_id", out int sid) && sid >= 0 && (uint)sid == childId.Value) continue;
                string name = row["name"]?.GetValue<string>() ?? "";
                if (!IsProfiledStreamer(name)) continue;
                if (!IsStreamerAttached(row)) continue;
                serving.Add(row.DeepClone());
            }
            if (serving.Count > 0)
                return new(true, "owned_session_exposed", serving);
        }

        // 3. Any active non-child remote WTS session (e.g. RDP / Shadow / Remote Assistance).
        if (snapshot["sessions"] is JsonArray sessions && sessions.Count > 0)
        {
            foreach (var item in sessions)
            {
                if (item is not JsonObject row) continue;
                bool isChild = row["child_session"] is JsonValue cs && cs.TryGetValue<bool>(out bool csVal) && csVal;
                if (!isChild && childId.HasValue && TryReadInt(row, "session_id", out int sid) && sid >= 0 && (uint)sid == childId.Value)
                    isChild = true;
                if (isChild) continue;
                if (!TryReadInt(row, "state", out int state) || state != 0) continue; // 0 == WTSActive
                if (!TryReadInt(row, "client_protocol_type", out int protocol) || protocol == 0) continue;
                return new(true, "owned_session_exposed", new JsonArray());
            }
            return new(false, "no_conflict", new JsonArray());
        }

        if (snapshot["remote_active"] is JsonValue ra && ra.TryGetValue<bool>(out bool remoteActive) && remoteActive)
            return new(true, "owned_session_exposed", new JsonArray());

        return new(false, "no_conflict", new JsonArray());
    }

    /// <summary>
    /// Decides whether the child session should be auto-reclaimed due to
    /// inactivity. Never fires when disabled (&lt;= 0), during takeover, while
    /// awaiting human input, during startup/opening, or while a command is
    /// actively executing.
    /// </summary>
    internal static bool ShouldReclaimIdle(
        long nowMs,
        long lastActivityMs,
        int idleTimeoutSeconds,
        bool takeover,
        bool awaitingHuman,
        bool executing,
        bool opening = false)
    {
        if (idleTimeoutSeconds <= 0) return false;
        if (takeover || awaitingHuman || executing || opening) return false;
        if (nowMs < lastActivityMs) return false;
        return (nowMs - lastActivityMs) >= (long)idleTimeoutSeconds * 1000L;
    }

    internal static long IdleSeconds(long nowMs, long lastActivityMs) =>
        nowMs <= lastActivityMs ? 0 : (nowMs - lastActivityMs) / 1000L;
}
