import QtQuick
import QtQuick.Controls
import QtQuick.Effects
import QtQuick.Shapes
import Quickshell
import Quickshell.Io
import Quickshell.Wayland
import qs.Commons as Commons
import qs.Ui

// Open-Skydive HUD : logo fixe + pastille "Listening" + mini tableau de bord.
// Le tableau de bord regroupe l'API Mistral, le choix du modèle Voxtral et les
// statistiques live du backend local (http://127.0.0.1:4517). Aucune fenêtre
// cliente n'est créée : tout vit dans des surfaces layer-shell.
Item {
  id: root

  property var shell: null

  // État du widget
  property bool listening: true
  property bool settingsOpen: false
  property bool widgetHidden: false

  // Boucle vocale du backend (GET /v1/voice/status + SSE /v1/events?types=voice)
  property string voiceState: "listening"
  property string liveTranscript: ""
  property string voiceError: ""
  property bool voiceControlBusy: false
  property string voiceControlAction: ""

  // Annotations écran (flèches / texte) envoyées par le backend (SSE annotations.updated)
  property var annotations: []

  // Mesure du transcript live pour adapter la largeur de la pastille en direct.
  TextMetrics {
    id: transcriptMetrics
    font.family: "Adwaita Sans"
    font.pixelSize: 13
    font.weight: Font.Medium
    text: root.liveTail
  }

  readonly property string liveTail: String(root.liveTranscript || "").trim()

  readonly property string pillText: {
    if (!root.listening) return "Paused"
    if (root.voiceError !== "") return "Micro indisponible"
    if (root.liveTail !== "") return root.liveTail
    if (root.voiceState === "thinking") return "En cours\u2026"
    if (root.voiceState === "connecting") return "Connexion\u2026"
    return "Listening"
  }

  readonly property bool pillShowsTranscript: root.listening && root.liveTail !== "" && root.voiceError === ""

  // Modèle de transcription : brouillon dans la fenêtre, puis enregistré.
  property string transcriptionModel: "voxtral-mini-transcribe-3"
  property string savedTranscriptionModel: "voxtral-mini-transcribe-3"
  // Conservé pour la compatibilité de settings.json (sélection IA retirée de la fenêtre).
  property string aiModel: "opencode-go/deepseek-v4.1-flash"
  property string savedAiModel: "opencode-go/deepseek-v4.1-flash"

  readonly property string configDir: (Quickshell.env("XDG_CONFIG_HOME") || (Quickshell.env("HOME") + "/.config")) + "/skydive"
  readonly property string configPath: configDir + "/settings.json"
  readonly property string backendBase: (Quickshell.env("OPEN_SKYDIVE_URL") || Quickshell.env("SKYDIVE_BACKEND_URL") || "http://127.0.0.1:4517").replace(/\/+$/, "")
  readonly property string backendDisplay: backendBase.replace(/^https?:\/\//, "")

  // Un seul HUD (pas de doublon écran interne + écran externe). Par défaut le premier
  // écran (écran principal) ; OPEN_SKYDIVE_HUD_SCREEN=DP-1 permet d'en choisir un autre.
  readonly property string preferredHudScreen: String(Quickshell.env("OPEN_SKYDIVE_HUD_SCREEN") || "").trim()
  readonly property var hudScreens: {
    var screens = Quickshell.screens
    if (!screens || screens.length === 0) return []
    if (root.preferredHudScreen !== "") {
      for (var i = 0; i < screens.length; i++) {
        if (String(screens[i].name) === root.preferredHudScreen) return [screens[i]]
      }
    }
    return [screens[0]]
  }
  // Cua's multi-monitor snapshots are normalised to the desktop bounding box
  // (origin = top-left of the leftmost/topmost monitor). Convert snapshot
  // coordinates to compositor logical coordinates before mapping to a screen.
  readonly property real snapshotOriginX: {
    var screens = Quickshell.screens
    if (!screens || screens.length === 0) return 0
    var m = Number(screens[0].x) || 0
    for (var i = 1; i < screens.length; i++) {
      var v = Number(screens[i].x) || 0
      if (v < m) m = v
    }
    return m
  }
  readonly property real snapshotOriginY: {
    var screens = Quickshell.screens
    if (!screens || screens.length === 0) return 0
    var m = Number(screens[0].y) || 0
    for (var i = 1; i < screens.length; i++) {
      var v = Number(screens[i].y) || 0
      if (v < m) m = v
    }
    return m
  }

  // Catalogue local (remplacé par celui du backend dès qu'il répond).
  property var transcriptionModels: [
    { id: "voxtral-mini-transcribe-3", name: "Voxtral Mini Transcribe 3", hint: "Rapide et précis, recommandé pour le temps réel" },
    { id: "voxtral-small-transcribe-3", name: "Voxtral Small Transcribe 3", hint: "Qualité supérieure, un peu plus lent" },
    { id: "voxtral-mini-latest", name: "Voxtral Mini (latest)", hint: "Alias historique, compatibilité" }
  ]

  // Données du backend Open-Skydive
  property bool backendOnline: false
  property bool backendLoading: false
  property bool refreshAgain: false
  property var backendCounts: ({ agents: 0, threads: 0, routines: 0, activeRuns: 0 })
  property bool mistralConfigured: false
  property string mistralSource: "none"
  property string mistralDefaultModel: "voxtral-mini-transcribe-3"
  property string transcriptionEndpoint: "/v1/audio/transcriptions"
  property int maxAudioBytes: 104857600
  property bool mistralStreaming: true
  property bool vaultHasMistralKey: false

  property var usageTotals: ({ runs: 0, failed: 0, inputTokens: 0, outputTokens: 0, cost: 0, ttftMsAvg: null })
  property var dailySeries: []
  property double chartMax: 1
  property double chartTotal: 0

  property double rssBytes: 0
  property double dbBytes: 0
  property int audioCalls: 0
  property double audioAvgMs: 0
  property string lastUpdatedLabel: ""

  property string keyInput: ""
  property string apiError: ""
  property string apiNotice: ""
  property bool saving: false
  property bool deletingKey: false

  readonly property string mistralSourceText: {
    if (root.mistralSource === "vault") return "Coffre Open-Skydive"
    if (root.mistralSource === "opencode") return "OpenCode"
    if (root.mistralSource === "env") return "Variable d'environnement"
    return "Aucune clé"
  }
  readonly property string mistralStatusText: {
    if (!root.backendOnline) return "Backend hors ligne"
    return root.mistralConfigured ? "Connectée · " + root.mistralSourceText : "Non configurée"
  }
  readonly property string apiHintText: {
    if (root.apiError !== "") return root.apiError
    if (root.apiNotice !== "") return root.apiNotice
    if (!root.backendOnline) return "Backend hors ligne — lancez Open-Skydive sur " + root.backendDisplay
    if (root.vaultHasMistralKey) return "Clé stockée chiffrée dans le coffre local (AES-256-GCM)."
    if (root.mistralConfigured) return "Clé active via " + root.mistralSourceText + " ; aucune clé dans le coffre."
    return "Aucune clé Mistral. Collez-la ci-dessus puis cliquez sur Enregistrer."
  }
  readonly property color apiHintColor: root.apiError !== "" ? "#8a3b3b" : root.apiNotice !== "" ? "#392d40" : "#6e5e66"

  // Dimensions du widget flottant (identiques à la version validée).
  readonly property int widgetWidth: 168
  readonly property int widgetHeight: 172
  readonly property int logoSize: 94
  readonly property int logoY: 36
  readonly property int pillBaseWidth: 138
  // Pendant la dictée la pastille s'adapte en direct à la largeur du texte (entre la
  // largeur de base et pillExpandedWidth). Au-delà, le label tronque à gauche avec "… texte".
  readonly property int pillExpandedWidth: 340
  readonly property int pillWidth: root.pillShowsTranscript
    ? Math.min(root.pillExpandedWidth, Math.max(root.pillBaseWidth, Math.ceil(transcriptMetrics.advanceWidth) + 62))
    : root.pillBaseWidth
  readonly property int pillHeight: 44
  readonly property int pillY: 112

  // ------------------------------------------------------------------ helpers

  function parseJsonSafe(raw) {
    try { return JSON.parse(String(raw || "")) } catch (e) { return null }
  }

  function pad2(n) { return String(n).length < 2 ? "0" + n : String(n) }

  function localTimeLabel() {
    var d = new Date()
    return pad2(d.getHours()) + ":" + pad2(d.getMinutes())
  }

  function fmtNumber(v) {
    var n = Math.round(Number(v) || 0)
    return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, "\u202f")
  }

  function fmtCompact(v) {
    var n = Number(v) || 0
    if (n >= 1000000) return (n / 1000000).toFixed(1).replace(".", ",") + "\u202fM"
    if (n >= 10000) return (n / 1000).toFixed(1).replace(".", ",") + "\u202fk"
    return fmtNumber(n)
  }

  function fmtMs(v) {
    if (v === null || v === undefined) return "—"
    var n = Number(v)
    if (!(n > 0)) return "—"
    if (n >= 1000) return (n / 1000).toFixed(1).replace(".", ",") + "\u202fs"
    return Math.round(n) + "\u202fms"
  }

  function fmtCost(v) {
    var n = Number(v) || 0
    if (n === 0) return "0,00\u202f$"
    if (n < 0.01) return n.toFixed(4).replace(".", ",") + "\u202f$"
    return n.toFixed(2).replace(".", ",") + "\u202f$"
  }

  function fmtBytes(v) {
    var n = Number(v) || 0
    if (n >= 1073741824) return (n / 1073741824).toFixed(1).replace(".", ",") + "\u202fGo"
    if (n >= 1048576) return Math.round(n / 1048576) + "\u202fMo"
    if (n >= 1024) return Math.round(n / 1024) + "\u202fKo"
    return Math.round(n) + "\u202fo"
  }

  function fmtAudioLimit(v) {
    var n = Number(v) || 0
    return n > 0 ? Math.round(n / 1048576) + "\u202fMo max" : "—"
  }

  // ------------------------------------------------------ annotation overlay

  function drawAnnotationArrow(ctx, x1, y1, x2, y2, color, width) {
    var dx = x2 - x1
    var dy = y2 - y1
    var len = Math.sqrt(dx * dx + dy * dy)
    var angle = Math.atan2(dy, dx)
    var head = Math.max(14, Math.min(42, width * 4.5 + 6))
    var spread = Math.PI / 7
    var w = Math.max(1, Math.min(30, Number(width) || 6))
    function strokeWith(col, lw) {
      ctx.strokeStyle = col
      ctx.lineWidth = lw
      ctx.beginPath()
      ctx.moveTo(x1, y1)
      ctx.lineTo(x2, y2)
      if (len > 1) {
        ctx.moveTo(x2, y2)
        ctx.lineTo(x2 + head * Math.cos(angle + Math.PI - spread), y2 + head * Math.sin(angle + Math.PI - spread))
        ctx.moveTo(x2, y2)
        ctx.lineTo(x2 + head * Math.cos(angle + Math.PI + spread), y2 + head * Math.sin(angle + Math.PI + spread))
      }
      ctx.stroke()
    }
    strokeWith("rgba(255,255,255,0.95)", w + 5)
    strokeWith(color, w)
  }

  function drawAnnotationText(ctx, x, y, text, color, size) {
    var px = Math.max(8, Math.min(200, Number(size) || 30))
    ctx.font = "700 " + Math.round(px) + "px \"Adwaita Sans\""
    ctx.textAlign = "left"
    ctx.textBaseline = "top"
    ctx.lineJoin = "round"
    ctx.lineCap = "round"
    var lines = String(text || "").split("\n")
    var lineHeight = Math.round(px * 1.22)
    for (var i = 0; i < lines.length; i++) {
      var ly = y + i * lineHeight
      ctx.strokeStyle = "rgba(255,255,255,0.96)"
      ctx.lineWidth = Math.max(4, px * 0.16)
      ctx.strokeText(lines[i], x, ly)
      ctx.fillStyle = color
      ctx.fillText(lines[i], x, ly)
    }
  }

  function paintAnnotations(ctx, win, items) {
    ctx.clearRect(0, 0, win.width, win.height)
    if (!items || items.length === 0) return
    ctx.save()
    ctx.lineCap = "round"
    ctx.lineJoin = "round"
    var ox = Number(win.originX) || 0
    var oy = Number(win.originY) || 0
    var shiftX = root.snapshotOriginX - ox
    var shiftY = root.snapshotOriginY - oy
    for (var i = 0; i < items.length; i++) {
      var a = items[i]
      if (!a || typeof a !== "object") continue
      var color = (typeof a.color === "string" && a.color !== "") ? a.color : "#ff5a36"
      if (a.kind === "arrow") {
        var x1 = Number(a.from_x) + shiftX
        var y1 = Number(a.from_y) + shiftY
        var x2 = Number(a.to_x) + shiftX
        var y2 = Number(a.to_y) + shiftY
        if (!isFinite(x1) || !isFinite(y1) || !isFinite(x2) || !isFinite(y2)) continue
        root.drawAnnotationArrow(ctx, x1, y1, x2, y2, color, a.width)
      } else if (a.kind === "text") {
        var lx = Number(a.x) + shiftX
        var ly = Number(a.y) + shiftY
        if (!isFinite(lx) || !isFinite(ly)) continue
        root.drawAnnotationText(ctx, lx, ly, a.text, color, a.size)
      }
    }
    ctx.restore()
  }

  function applyAnnotations(raw) {
    var j = root.parseJsonSafe(raw)
    if (!j) return
    if (Array.isArray(j.data)) root.annotations = j.data
    else if (Array.isArray(j.annotations)) root.annotations = j.annotations
  }

  function refreshAnnotations() {
    if (annotationsProcess.running) return
    annotationsProcess.running = true
  }

  // ------------------------------------------------------------------ actions

  function applySettingsText(raw) {
    var parsed = parseJsonSafe(raw)
    if (!parsed || typeof parsed !== "object") return
    if (typeof parsed.aiModel === "string" && parsed.aiModel.trim() !== "") {
      root.savedAiModel = parsed.aiModel.trim()
      root.aiModel = root.savedAiModel
    }
    if (typeof parsed.transcriptionModel === "string" && parsed.transcriptionModel.trim() !== "") {
      root.savedTranscriptionModel = parsed.transcriptionModel.trim()
      root.transcriptionModel = root.savedTranscriptionModel
    }
    root.widgetHidden = parsed.widgetHidden === true
    if (root.widgetHidden) root.settingsOpen = false
  }

  function persist() {
    settingsFile.setText(JSON.stringify({
      aiModel: root.savedAiModel,
      transcriptionModel: root.savedTranscriptionModel,
      widgetHidden: root.widgetHidden
    }, null, 2) + "\n")
  }

  function selectTranscriptionModel(id) {
    var value = String(id || "")
    if (value === "") return
    root.transcriptionModel = value
  }

  // Bouton « Enregistrer » : enregistre la clé Mistral si saisie, applique le
  // modèle choisi, puis masque la fenêtre.
  function saveSettings() {
    root.savedTranscriptionModel = root.transcriptionModel
    root.persist()
    root.settingsOpen = false
  }

  function discardDraft() {
    root.transcriptionModel = root.savedTranscriptionModel
  }

  function openSettings() {
    root.discardDraft()
    root.keyInput = ""
    if (typeof apiKeyField !== "undefined") apiKeyField.text = ""
    root.apiError = ""
    root.apiNotice = ""
    root.settingsOpen = true
    root.refreshBackend()
    Qt.callLater(function() {
      if (root.settingsOpen) keyScope.forceActiveFocus()
    })
  }

  // ✕, Échap, clic extérieur : masque la fenêtre sans enregistrer.
  function closeSettings() {
    if (root.settingsOpen) root.discardDraft()
    root.settingsOpen = false
  }

  function toggleSettings() {
    if (root.settingsOpen) root.closeSettings()
    else root.openSettings()
  }

  function toggleWidget() {
    root.widgetHidden = !root.widgetHidden
    if (root.widgetHidden) {
      root.discardDraft()
      root.settingsOpen = false
    }
    root.persist()
  }

  function setWidgetHidden(hidden) {
    root.widgetHidden = hidden === true
    if (root.widgetHidden) {
      root.discardDraft()
      root.settingsOpen = false
    }
    root.persist()
  }

  function saveAll() {
    if (root.saving) return
    root.apiError = ""
    root.apiNotice = ""
    var key = String(root.keyInput || "").trim()
    if (key === "") {
      root.saveSettings()
      return
    }
    if (!root.backendOnline) {
      root.apiError = "Backend hors ligne : impossible d'enregistrer la clé Mistral."
      return
    }
    root.saving = true
    putSecretProcess.command = [
      "curl", "-fsS", "--max-time", "8", "-X", "PUT",
      "-H", "Content-Type: application/json",
      "--data-binary", JSON.stringify({ value: key }),
      root.backendBase + "/v1/secrets/MISTRAL_API_KEY"
    ]
    putSecretProcess.running = true
  }

  function removeVaultKey() {
    if (root.deletingKey) return
    if (!root.backendOnline) {
      root.apiError = "Backend hors ligne : impossible de retirer la clé."
      return
    }
    root.apiError = ""
    root.apiNotice = ""
    root.deletingKey = true
    deleteSecretProcess.running = true
  }

  // ------------------------------------------------------------ backend data

  function buildDailySeries(daily) {
    var byDay = ({})
    var rows = Array.isArray(daily) ? daily : []
    for (var i = 0; i < rows.length; i++) {
      var r = rows[i] || {}
      var k = String(r.day || "")
      if (k === "") continue
      if (!byDay[k]) byDay[k] = { tokens: 0, runs: 0 }
      byDay[k].tokens += (Number(r.inputTokens) || 0) + (Number(r.outputTokens) || 0)
      byDay[k].runs += Number(r.runs) || 0
    }
    var names = ["di", "lu", "ma", "me", "je", "ve", "sa"]
    var now = new Date()
    var out = []
    var maxV = 1
    var total = 0
    for (var back = 6; back >= 0; back--) {
      var d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - back)
      var key = d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate())
      var rec = byDay[key] || { tokens: 0, runs: 0 }
      total += rec.tokens
      if (rec.tokens > maxV) maxV = rec.tokens
      out.push({ day: key, label: names[d.getDay()], tokens: rec.tokens, runs: rec.runs, isToday: back === 0 })
    }
    root.chartMax = maxV
    root.chartTotal = total
    root.dailySeries = out
  }

  function applyBackendStatus(raw) {
    var j = parseJsonSafe(raw)
    if (!j || !j.ok) return
    root.backendOnline = true
    var c = j.counts || {}
    root.backendCounts = {
      agents: Number(c.agents) || 0,
      threads: Number(c.threads) || 0,
      routines: Number(c.routines) || 0,
      activeRuns: Number(c.activeRuns) || 0
    }
    var tr = j.transcription || {}
    root.mistralConfigured = tr.configured === true
    root.mistralSource = String(tr.source || "none")
    root.mistralDefaultModel = String(tr.defaultModel || "voxtral-mini-transcribe-3")
    root.mistralStreaming = tr.streaming !== false
    root.transcriptionEndpoint = String(tr.endpoint || "/v1/audio/transcriptions")
    root.maxAudioBytes = Number(tr.maxAudioBytes) || 104857600
    if (Array.isArray(tr.models) && tr.models.length > 0) {
      var hints = {
        "voxtral-mini-transcribe-3": "Rapide et précis, recommandé pour le temps réel",
        "voxtral-small-transcribe-3": "Qualité supérieure, un peu plus lent",
        "voxtral-mini-latest": "Alias historique, compatibilité"
      }
      var list = []
      for (var i = 0; i < tr.models.length; i++) {
        var m = tr.models[i] || {}
        var id = String(m.id || "")
        if (id === "") continue
        list.push({
          id: id,
          name: String(m.name || id),
          hint: hints[id] || String(m.hint || "")
        })
      }
      if (list.length > 0) root.transcriptionModels = list
    }
    root.backendLoading = false
    if (root.apiError.indexOf("Backend hors ligne") !== -1) root.apiError = ""
    root.lastUpdatedLabel = root.localTimeLabel()
    if (j.voice) root.applyVoiceStatus(j.voice)
  }

  // ------------------------------------------------------- boucle vocale live

  function applyVoiceStatus(v) {
    if (!v || typeof v !== "object") return
    if (typeof v.state === "string") root.voiceState = v.state
    if (v.enabled !== undefined || v.paused !== undefined) {
      root.listening = !!v.enabled && !v.paused
    } else if (typeof v.state === "string") {
      root.listening = v.state === "listening" || v.state === "thinking" || v.state === "connecting"
    }
    // Keep the last spoken phrase visible while the agent is working ("thinking");
    // only clear when the loop is back to listening/idle/paused or a new capture starts.
    if (typeof v.partial === "string" && v.partial !== "") root.liveTranscript = v.partial
    else if (v.state === "listening" || v.state === "connecting" || v.state === "idle" || v.state === "paused" || v.state === "error") root.liveTranscript = ""
    root.voiceError = (typeof v.error === "string" && v.error !== "") ? v.error : ""
    if (root.voiceError !== "" && v.state === "listening") root.voiceError = ""
  }

  function handleVoiceFrame(raw) {
    var lines = String(raw || "").split("\n")
    var payload = ""
    for (var i = 0; i < lines.length; i++) {
      var line = String(lines[i] || "")
      if (line.indexOf("data:") === 0) payload += line.slice(5).trim()
    }
    if (payload === "") return
    var ev = root.parseJsonSafe(payload)
    if (!ev || !ev.type) return
    root.backendOnline = true
    var d = ev.data || {}
    if (ev.type === "voice.state") {
      root.voiceState = String(d.state || root.voiceState)
      if (typeof d.partial === "string" && d.partial !== "") root.liveTranscript = d.partial
      else if (d.state === "listening" || d.state === "connecting" || d.state === "idle" || d.state === "paused" || d.state === "error") root.liveTranscript = ""
      if (d.error !== undefined && d.error !== null && String(d.error) !== "") root.voiceError = String(d.error)
      else root.voiceError = ""
      root.listening = d.state === "listening" || d.state === "thinking" || d.state === "connecting"
    } else if (ev.type === "voice.transcript.delta") {
      if (typeof d.text === "string") root.liveTranscript = d.text
      root.voiceError = ""
    } else if (ev.type === "voice.transcript.final") {
      // Keep the final phrase visible while Mistral Large 4 executes the command.
      if (typeof d.text === "string" && d.text !== "") root.liveTranscript = d.text
    } else if (ev.type === "voice.result") {
      // Don't clear here: the following voice.state (listening/idle/paused) clears it,
      // avoiding a one-frame flash of "En cours…" after the result.
    } else if (ev.type === "voice.error") {
      root.voiceError = String(d.error || "Erreur micro")
      root.liveTranscript = ""
    } else if (ev.type === "voice.command") {
      root.voiceState = "thinking"
    } else if (ev.type === "annotations.updated") {
      if (Array.isArray(d.annotations)) root.annotations = d.annotations
    }
  }

  function refreshVoice() {
    if (voiceStatusProcess.running) return
    voiceStatusProcess.running = true
  }

  function toggleListening() {
    if (voiceControlProcess.running) return
    var action = root.listening ? "pause" : (root.voiceState === "paused" ? "resume" : "start")
    root.voiceControlAction = action
    root.voiceControlBusy = true
    root.liveTranscript = ""
    root.voiceError = ""
    root.listening = action !== "pause"
    voiceControlProcess.command = [
      "curl", "-fsS", "--max-time", "12", "-X", "POST",
      root.backendBase + "/v1/voice/" + action
    ]
    voiceControlProcess.running = true
  }

  function applyUsage(raw) {
    var j = parseJsonSafe(raw)
    if (!j) return
    var t = j.totals || {}
    root.usageTotals = {
      runs: Number(t.runs) || 0,
      failed: Number(t.failed) || 0,
      inputTokens: Number(t.inputTokens) || 0,
      outputTokens: Number(t.outputTokens) || 0,
      cost: Number(t.cost) || 0,
      ttftMsAvg: (t.ttftMsAvg === null || t.ttftMsAvg === undefined) ? null : Number(t.ttftMsAvg)
    }
    root.buildDailySeries(j.daily || [])
  }

  function applyMetrics(raw) {
    var j = parseJsonSafe(raw)
    if (!j) return
    root.rssBytes = Number(j.rssBytes) || 0
    root.dbBytes = Number(j.dbBytes) || 0
    var routes = (j.http && j.http.routes) || ({})
    var r = routes["POST /v1/audio/transcriptions"] || ({})
    root.audioCalls = Number(r.count) || 0
    root.audioAvgMs = Number(r.avgMs) || 0
  }

  function applySecrets(raw) {
    var j = parseJsonSafe(raw)
    if (!j || !Array.isArray(j.data)) return
    var has = false
    for (var i = 0; i < j.data.length; i++) {
      var item = j.data[i]
      var name = (typeof item === "string") ? item : String((item && item.name) || "")
      if (name === "MISTRAL_API_KEY") has = true
    }
    root.vaultHasMistralKey = has
  }

  function refreshBackend() {
    if (statusProcess.running || usageProcess.running || metricsProcess.running || secretsProcess.running) {
      root.refreshAgain = true
      refreshRetryTimer.restart()
      return
    }
    root.refreshAgain = false
    root.backendLoading = true
    statusProcess.running = true
    usageProcess.running = true
    metricsProcess.running = true
    secretsProcess.running = true
  }

  // ------------------------------------------------------------------ services

  Process {
    id: ensureDirProcess
    command: ["mkdir", "-p", root.configDir]
    onExited: settingsFile.reload()
  }

  FileView {
    id: settingsFile
    path: root.configPath
    watchChanges: true
    atomicWrites: true
    printErrors: false
    onLoaded: root.applySettingsText(text())
    onFileChanged: reload()
  }

  Timer {
    interval: 15000
    repeat: true
    running: root.settingsOpen
    onTriggered: root.refreshBackend()
  }

  Timer {
    id: refreshRetryTimer
    interval: 160
    repeat: true
    running: root.refreshAgain
    onTriggered: {
      if (!statusProcess.running && !usageProcess.running && !metricsProcess.running && !secretsProcess.running) {
        root.refreshAgain = false
        refreshRetryTimer.stop()
        root.refreshBackend()
      }
    }
  }

  Process {
    id: statusProcess
    command: ["curl", "-fsS", "--max-time", "3", root.backendBase + "/v1/status"]
    stdout: StdioCollector { id: statusStdout; waitForEnd: true }
    stderr: StdioCollector { waitForEnd: true }
    onExited: function(exitCode) {
      if (exitCode === 0) root.applyBackendStatus(statusStdout.text)
      else {
        root.backendOnline = false
        root.backendLoading = false
      }
    }
  }

  Process {
    id: usageProcess
    command: ["curl", "-fsS", "--max-time", "3", root.backendBase + "/v1/usage?days=7"]
    stdout: StdioCollector { id: usageStdout; waitForEnd: true }
    stderr: StdioCollector { waitForEnd: true }
    onExited: function(exitCode) {
      if (exitCode === 0) root.applyUsage(usageStdout.text)
    }
  }

  Process {
    id: metricsProcess
    command: ["curl", "-fsS", "--max-time", "3", root.backendBase + "/v1/metrics"]
    stdout: StdioCollector { id: metricsStdout; waitForEnd: true }
    stderr: StdioCollector { waitForEnd: true }
    onExited: function(exitCode) {
      if (exitCode === 0) root.applyMetrics(metricsStdout.text)
    }
  }

  Process {
    id: secretsProcess
    command: ["curl", "-fsS", "--max-time", "3", root.backendBase + "/v1/secrets"]
    stdout: StdioCollector { id: secretsStdout; waitForEnd: true }
    stderr: StdioCollector { waitForEnd: true }
    onExited: function(exitCode) {
      if (exitCode === 0) root.applySecrets(secretsStdout.text)
    }
  }

  Process {
    id: putSecretProcess
    command: []
    stdout: StdioCollector { id: putSecretStdout; waitForEnd: true }
    stderr: StdioCollector { id: putSecretStderr; waitForEnd: true }
    onExited: function(exitCode) {
      root.saving = false
      if (exitCode === 0) {
        root.keyInput = ""
        if (typeof apiKeyField !== "undefined") apiKeyField.text = ""
        root.apiError = ""
        root.apiNotice = "Clé enregistrée"
        root.refreshBackend()
        root.saveSettings()
      } else {
        var raw = String(putSecretStdout.text || "").trim()
        var msg = "Impossible d'enregistrer la clé Mistral."
        var parsed = root.parseJsonSafe(raw)
        if (parsed && parsed.error && parsed.error.message) msg = String(parsed.error.message)
        else if (raw !== "") msg = raw.slice(0, 140)
        else if (!root.backendOnline) msg = "Backend hors ligne : impossible d'enregistrer la clé."
        root.apiError = msg
      }
    }
  }

  Process {
    id: deleteSecretProcess
    command: ["curl", "-fsS", "--max-time", "8", "-X", "DELETE", root.backendBase + "/v1/secrets/MISTRAL_API_KEY"]
    stdout: StdioCollector { id: deleteSecretStdout; waitForEnd: true }
    stderr: StdioCollector { waitForEnd: true }
    onExited: function(exitCode) {
      root.deletingKey = false
      if (exitCode === 0) {
        root.apiError = ""
        root.apiNotice = "Clé retirée du coffre"
        root.refreshBackend()
      } else {
        root.apiError = "Impossible de retirer la clé du coffre."
      }
    }
  }

  // --- Live voice: status, control and real-time transcript (SSE) -------------

  Process {
    id: voiceStatusProcess
    command: ["curl", "-fsS", "--max-time", "3", root.backendBase + "/v1/voice/status"]
    stdout: StdioCollector { id: voiceStatusStdout; waitForEnd: true }
    stderr: StdioCollector { waitForEnd: true }
    onExited: function(exitCode) {
      if (exitCode === 0) root.applyVoiceStatus(root.parseJsonSafe(voiceStatusStdout.text))
    }
  }

  Process {
    id: voiceControlProcess
    command: []
    stdout: StdioCollector { id: voiceControlStdout; waitForEnd: true }
    stderr: StdioCollector { waitForEnd: true }
    onExited: function(exitCode) {
      root.voiceControlBusy = false
      if (exitCode === 0) {
        var parsed = root.parseJsonSafe(voiceControlStdout.text)
        if (parsed) root.applyVoiceStatus(parsed)
        else root.refreshVoice()
      } else {
        root.voiceError = "Commande vocale impossible"
        root.refreshVoice()
      }
    }
  }

  Process {
    id: annotationsProcess
    command: ["curl", "-fsS", "--max-time", "3", root.backendBase + "/v1/annotations"]
    stdout: StdioCollector { id: annotationsStdout; waitForEnd: true }
    stderr: StdioCollector { waitForEnd: true }
    onExited: function(exitCode) {
      if (exitCode === 0) root.applyAnnotations(annotationsStdout.text)
    }
  }

  // Un seul flux SSE pour la pastille + les annotations écran.
  Process {
    id: voiceEventsProcess
    command: ["curl", "-N", "-sS", "--connect-timeout", "2", root.backendBase + "/v1/events?types=voice,annotations"]
    stdout: SplitParser {
      splitMarker: "\n\n"
      onRead: function(data) { root.handleVoiceFrame(data) }
    }
    stderr: StdioCollector { waitForEnd: true }
    onStarted: {
      root.refreshVoice()
      root.refreshAnnotations()
    }
    onExited: function(exitCode) {
      voiceEventsRestart.start()
    }
  }

  Timer {
    id: voiceEventsRestart
    interval: 1500
    repeat: false
    onTriggered: {
      if (!voiceEventsProcess.running) voiceEventsProcess.running = true
    }
  }

  Commons.ShellIpc {
    target: "skydive.logo"
    function toggleWidget(): void { root.toggleWidget() }
    function showWidget(): void { root.setWidgetHidden(false) }
    function hideWidget(): void { root.setWidgetHidden(true) }
    function openSettings(): void { root.openSettings() }
    function closeSettings(): void { root.closeSettings() }
    function toggleSettings(): void { root.toggleSettings() }
    function selectTranscriptionModel(id: string): void { root.selectTranscriptionModel(id) }
    function saveSettings(): void { root.saveSettings() }
    function refreshBackend(): void { root.refreshBackend() }
    function toggleListening(): void { root.toggleListening() }
    function pauseVoice(): void { if (root.listening) root.toggleListening() }
    function resumeVoice(): void { if (!root.listening) root.toggleListening() }
    function saveApiKey(key: string): void { root.keyInput = String(key || ""); root.saveAll() }
    function removeVaultKey(): void { root.removeVaultKey() }
    function status(): string {
      var screenNames = []
      for (var i = 0; i < Quickshell.screens.length; i++) screenNames.push(String(Quickshell.screens[i].name))
      return JSON.stringify({
        widgetHidden: root.widgetHidden,
        settingsOpen: root.settingsOpen,
        listening: root.listening,
        voiceState: root.voiceState,
        liveTranscript: root.liveTranscript,
        transcriptionModel: root.transcriptionModel,
        savedTranscriptionModel: root.savedTranscriptionModel,
        backendOnline: root.backendOnline,
        mistralConfigured: root.mistralConfigured,
        mistralSource: root.mistralSource,
        hudScreen: root.hudScreens.length > 0 ? String(root.hudScreens[0].name) : "",
        screens: screenNames,
        screenLayout: (function() {
          var out = []
          for (var j = 0; j < Quickshell.screens.length; j++) {
            var s = Quickshell.screens[j]
            out.push({ name: String(s.name), x: Number(s.x), y: Number(s.y), width: Number(s.width), height: Number(s.height) })
          }
          return out
        })(),
        snapshotOrigin: { x: root.snapshotOriginX, y: root.snapshotOriginY },
        annotationCount: root.annotations.length
      })
    }
  }

  Component.onCompleted: {
    ensureDirProcess.running = true
    root.refreshBackend()
    root.refreshVoice()
    root.refreshAnnotations()
    voiceEventsProcess.running = true
  }

  // ------------------------------------------------------- widget flottant

  Variants {
    model: root.hudScreens

    PanelWindow {
      id: overlay
      required property var modelData

      screen: modelData
      visible: !root.widgetHidden
      implicitHeight: root.widgetHeight
      color: "transparent"
      exclusionMode: ExclusionMode.Ignore
      WlrLayershell.namespace: "skydive-logo"
      WlrLayershell.layer: WlrLayer.Overlay
      WlrLayershell.keyboardFocus: WlrKeyboardFocus.None

      // Zone interactive explicite : la pastille seule.
      mask: Region {
        x: Math.round((overlay.width - root.pillWidth) / 2)
        y: root.pillY
        width: root.pillWidth
        height: root.pillHeight
        radius: root.pillHeight / 2
      }

      anchors {
        top: true
        left: true
        right: true
      }

      Item {
        id: widget
        width: root.widgetWidth
        height: root.widgetHeight
        anchors.horizontalCenter: parent.horizontalCenter
        anchors.top: parent.top

        // Pastille façon verre dépoli, DERRIÈRE le logo.
        Rectangle {
          id: pill
          z: 1
          width: root.pillWidth
          height: root.pillHeight
          radius: height / 2
          anchors.horizontalCenter: parent.horizontalCenter
          y: root.pillY
          border.width: 1
          border.color: Qt.rgba(0.35, 0.25, 0.32, 0.14)
          gradient: Gradient {
            GradientStop { position: 0.0; color: Qt.rgba(0.97, 0.91, 0.89, 0.93) }
            GradientStop { position: 1.0; color: Qt.rgba(0.86, 0.80, 0.81, 0.93) }
          }

          layer.enabled: true
          layer.effect: MultiEffect {
            shadowEnabled: true
            shadowColor: "#000000"
            shadowOpacity: 0.32
            shadowBlur: 0.5
            shadowHorizontalOffset: 0
            shadowVerticalOffset: 4
          }

          // Reflet supérieur du verre.
          Rectangle {
            anchors.fill: parent
            anchors.margins: 1
            radius: parent.radius - 1
            gradient: Gradient {
              GradientStop { position: 0.0; color: Qt.rgba(1, 1, 1, 0.42) }
              GradientStop { position: 0.48; color: Qt.rgba(1, 1, 1, 0.0) }
            }
          }

          Text {
            id: label
            anchors.left: parent.left
            anchors.leftMargin: root.pillShowsTranscript ? 16 : 15
            anchors.right: actionButton.left
            anchors.rightMargin: 8
            anchors.verticalCenter: parent.verticalCenter
            text: root.pillText
            color: "#392d40"
            font.family: "Adwaita Sans"
            font.pixelSize: root.pillShowsTranscript ? 13 : 16
            font.weight: root.pillShowsTranscript ? Font.Medium : Font.DemiBold
            textFormat: Text.PlainText
            elide: Text.ElideLeft
            wrapMode: Text.NoWrap
            maximumLineCount: 1
          }

          // Un clic sur la pastille (hors bouton stop) ouvre les réglages de modèles.
          MouseArea {
            id: pillOpenMouse
            anchors.fill: parent
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onClicked: root.openSettings()
          }

          // Bouton stop / reprise : 28 × 28, centré verticalement dans la pastille.
          Rectangle {
            id: actionButton
            width: 28
            height: 28
            radius: 14
            anchors.right: parent.right
            anchors.rightMargin: 7
            anchors.verticalCenter: parent.verticalCenter
            border.width: 1
            border.color: Qt.rgba(1, 1, 1, 0.14)
            gradient: Gradient {
              GradientStop { position: 0.0; color: "#242424" }
              GradientStop { position: 1.0; color: "#0d0d0d" }
            }

            // Carré d'arrêt : 10 × 10 aux coordonnées entières (9, 9) => centre exact (14, 14).
            Rectangle {
              visible: root.listening
              x: 9
              y: 9
              width: 10
              height: 10
              radius: 2.8
              color: "#f7f1f0"
            }

            // Triangle de reprise centré exactement sur (14, 14).
            Shape {
              visible: !root.listening
              anchors.fill: parent
              antialiasing: true
              ShapePath {
                fillColor: "#f7f1f0"
                strokeColor: "#f7f1f0"
                strokeWidth: 3
                capStyle: ShapePath.RoundCap
                joinStyle: ShapePath.RoundJoin
                startX: 9.6
                startY: 8.5
                PathLine { x: 18.4; y: 14 }
                PathLine { x: 9.6; y: 19.5 }
                PathLine { x: 9.6; y: 8.5 }
              }
            }

            // Survol discret, sans déplacement.
            Rectangle {
              anchors.fill: parent
              radius: parent.radius
              color: "#ffffff"
              opacity: actionMouse.containsMouse ? 0.10 : 0.0
            }

            MouseArea {
              id: actionMouse
              anchors.fill: parent
              hoverEnabled: true
              cursorShape: Qt.PointingHandCursor
              onClicked: root.toggleListening()
            }
          }
        }

        // Logo fixe, devant la pastille, sans aucune animation.
        Image {
          id: logo
          z: 2
          width: root.logoSize
          height: root.logoSize
          anchors.horizontalCenter: parent.horizontalCenter
          y: root.logoY
          source: Qt.resolvedUrl("skydive-logo.png")
          sourceSize.width: 512
          sourceSize.height: 512
          fillMode: Image.PreserveAspectFit
          smooth: true
          mipmap: true
          cache: true
          asynchronous: false
        }
      }
    }
  }

  // ------------------------------------------- annotations plein écran (agents)

  Variants {
    model: Quickshell.screens

    PanelWindow {
      id: annotationWindow
      required property var modelData
      readonly property real originX: Number(modelData && modelData.x !== undefined ? modelData.x : 0)
      readonly property real originY: Number(modelData && modelData.y !== undefined ? modelData.y : 0)

      screen: modelData
      visible: root.annotations.length > 0
      color: "transparent"
      exclusionMode: ExclusionMode.Ignore
      WlrLayershell.namespace: "skydive-annotations"
      WlrLayershell.layer: WlrLayer.Overlay
      WlrLayershell.keyboardFocus: WlrKeyboardFocus.None
      anchors { top: true; bottom: true; left: true; right: true }
      // Surface entièrement click-through : les flèches/textes ne captent jamais la souris.
      mask: Region { x: 0; y: 0; width: 0; height: 0 }

      Canvas {
        id: annotationCanvas
        anchors.fill: parent
        property var items: root.annotations
        onItemsChanged: requestPaint()
        onWidthChanged: requestPaint()
        onHeightChanged: requestPaint()
        onPaint: {
          var c = getContext("2d")
          root.paintAnnotations(c, annotationWindow, items)
        }
      }
    }
  }

  // --------------------------------------------------- mini tableau de bord

  OverlayWindow {
    id: settingsOverlay
    shown: root.settingsOpen
    shownKeyboardFocus: WlrKeyboardFocus.Exclusive
    WlrLayershell.namespace: "skydive-settings"

    Connections {
      target: settingsOverlay
      function onShownChanged() {
        if (settingsOverlay.shown) {
          Qt.callLater(function() {
            if (root.settingsOpen) keyScope.forceActiveFocus()
          })
        } else {
          apiKeyField.focus = false
        }
      }
    }

    FocusScope {
      id: keyScope
      anchors.fill: parent
      focus: true

      Keys.onEscapePressed: function(event) {
        root.closeSettings()
        event.accepted = true
      }

      // Fond assombri : un clic en dehors de la carte masque la fenêtre.
      Rectangle {
        anchors.fill: parent
        color: Qt.rgba(0.07, 0.05, 0.07, 0.42)

        MouseArea {
          anchors.fill: parent
          onClicked: root.closeSettings()
        }
      }

      Rectangle {
        id: cardShadow
        anchors.fill: card
        radius: card.radius
        color: "#111111"
        layer.enabled: true
        layer.effect: MultiEffect {
          shadowEnabled: true
          shadowColor: "#000000"
          shadowOpacity: 0.5
          shadowBlur: 0.7
          shadowHorizontalOffset: 0
          shadowVerticalOffset: 14
        }
      }

      // Carte principale : même palette beige/frostée que la pastille Listening.
      Rectangle {
        id: card
        width: 760
        height: 636
        anchors.centerIn: parent
        radius: 22
        border.width: 1
        border.color: Qt.rgba(0.35, 0.25, 0.32, 0.20)
        gradient: Gradient {
          GradientStop { position: 0.0; color: "#f8ede8" }
          GradientStop { position: 0.55; color: "#f1e2dd" }
          GradientStop { position: 1.0; color: "#e7d7d3" }
        }

        MouseArea {
          anchors.fill: parent
          acceptedButtons: Qt.AllButtons
          onWheel: function(wheel) { wheel.accepted = true }
        }

        // ---------------------------------------------------------- en-tête
        Image {
          x: 28
          y: 22
          width: 32
          height: 32
          source: Qt.resolvedUrl("skydive-logo.png")
          sourceSize.width: 96
          sourceSize.height: 96
          fillMode: Image.PreserveAspectFit
          smooth: true
          mipmap: true
        }

        Text {
          x: 70
          y: 17
          text: "Skydive"
          color: "#392d40"
          font.family: "Adwaita Sans"
          font.pixelSize: 19
          font.weight: Font.DemiBold
          textFormat: Text.PlainText
        }

        Text {
          x: 70
          y: 43
          text: "Tableau de bord"
          color: "#7d6d75"
          font.family: "Adwaita Sans"
          font.pixelSize: 11
          textFormat: Text.PlainText
        }

        // Statut du backend
        Rectangle {
          id: backendChip
          anchors.right: refreshButton.left
          anchors.rightMargin: 8
          anchors.top: parent.top
          anchors.topMargin: 22
          height: 28
          width: backendChipRow.width + 20
          radius: 14
          color: Qt.rgba(1, 1, 1, 0.30)
          border.width: 1
          border.color: Qt.rgba(0.22, 0.17, 0.25, 0.14)

          Row {
            id: backendChipRow
            anchors.centerIn: parent
            spacing: 6

            Rectangle {
              width: 6
              height: 6
              radius: 3
              anchors.verticalCenter: parent.verticalCenter
              color: root.backendOnline ? "#392d40" : "transparent"
              border.width: root.backendOnline ? 0 : 1.3
              border.color: "#8a7a81"
            }

            Text {
              text: root.backendOnline ? "Backend en ligne" : "Backend hors ligne"
              color: "#564851"
              font.family: "Adwaita Sans"
              font.pixelSize: 10
              font.weight: Font.DemiBold
              textFormat: Text.PlainText
            }
          }
        }

        Rectangle {
          id: refreshButton
          x: card.width - 28 - 30 - 38
          y: 21
          width: 30
          height: 30
          radius: 15
          color: refreshMouse.containsMouse ? Qt.rgba(0.22, 0.17, 0.24, 0.08) : "transparent"

          Text {
            anchors.centerIn: parent
            text: "↻"
            color: root.backendLoading ? "#c2b3b8" : "#85757c"
            font.family: "Adwaita Sans"
            font.pixelSize: 15
          }

          MouseArea {
            id: refreshMouse
            anchors.fill: parent
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onClicked: root.refreshBackend()
          }
        }

        Rectangle {
          id: closeButton
          x: card.width - 28 - 30
          y: 21
          width: 30
          height: 30
          radius: 15
          color: closeMouse.containsMouse ? Qt.rgba(0.22, 0.17, 0.24, 0.09) : "transparent"

          Text {
            anchors.centerIn: parent
            text: "✕"
            color: closeMouse.containsMouse ? "#392d40" : "#85757c"
            font.family: "Adwaita Sans"
            font.pixelSize: 13
          }

          MouseArea {
            id: closeMouse
            anchors.fill: parent
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onClicked: root.closeSettings()
          }
        }

        // ==================================================== API Mistral
        Rectangle {
          id: apiCard
          x: 28
          y: 88
          width: 412
          height: 156
          radius: 16
          color: Qt.rgba(1, 1, 1, 0.40)
          border.width: 1
          border.color: Qt.rgba(0.22, 0.17, 0.25, 0.12)

          Text {
            x: 16
            y: 14
            text: "API Mistral"
            color: "#392d40"
            font.family: "Adwaita Sans"
            font.pixelSize: 13
            font.weight: Font.DemiBold
            textFormat: Text.PlainText
          }

          Text {
            anchors.right: parent.right
            anchors.rightMargin: 16
            anchors.top: parent.top
            anchors.topMargin: 15
            text: (root.mistralConfigured ? "● " : "○ ") + root.mistralStatusText
            color: (root.backendOnline && root.mistralConfigured) ? "#392d40" : "#7d6d75"
            font.family: "Adwaita Sans"
            font.pixelSize: 10
            font.weight: Font.DemiBold
            textFormat: Text.PlainText
          }

          TextField {
            id: apiKeyField
            x: 16
            y: 42
            width: parent.width - 32
            height: 36
            placeholderText: "Coller une clé API Mistral…"
            placeholderTextColor: "#9b8b92"
            color: "#392d40"
            echoMode: TextInput.Password
            font.family: "Adwaita Sans"
            font.pixelSize: 12
            selectByMouse: true
            selectionColor: Qt.rgba(0.22, 0.17, 0.24, 0.18)
            selectedTextColor: "#392d40"
            leftPadding: 14
            rightPadding: 34
            verticalAlignment: TextInput.AlignVCenter

            background: Rectangle {
              radius: 10
              color: Qt.rgba(1, 1, 1, 0.52)
              border.width: 1
              border.color: apiKeyField.activeFocus ? "#392d40" : Qt.rgba(0.22, 0.17, 0.25, 0.16)
            }

            onTextChanged: {
              root.keyInput = text
              if (text !== "") {
                root.apiError = ""
                root.apiNotice = ""
              }
            }

            onAccepted: root.saveAll()

            Keys.onEscapePressed: function(event) {
              root.closeSettings()
              event.accepted = true
            }
          }

          Rectangle {
            visible: apiKeyField.text.length > 0
            x: apiKeyField.width - 12
            y: apiKeyField.y + 8
            width: 20
            height: 20
            radius: 10
            color: keyClearMouse.containsMouse ? Qt.rgba(0.22, 0.17, 0.25, 0.09) : "transparent"

            Text {
              anchors.centerIn: parent
              text: "✕"
              color: "#7d6d75"
              font.family: "Adwaita Sans"
              font.pixelSize: 10
            }

            MouseArea {
              id: keyClearMouse
              anchors.fill: parent
              hoverEnabled: true
              cursorShape: Qt.PointingHandCursor
              onClicked: {
                apiKeyField.text = ""
                root.keyInput = ""
              }
            }
          }

          Text {
            x: 16
            y: 85
            width: parent.width - 32
            height: 28
            text: root.apiHintText
            color: root.apiHintColor
            font.family: "Adwaita Sans"
            font.pixelSize: 10
            lineHeight: 1.05
            wrapMode: Text.WordWrap
            maximumLineCount: 2
            elide: Text.ElideRight
            textFormat: Text.PlainText
          }

          Text {
            x: 16
            y: 121
            width: parent.width - 32 - (root.vaultHasMistralKey ? 96 : 0)
            text: (root.mistralStreaming ? "Streaming SSE" : "Synchrone")
              + "  ·  " + root.fmtAudioLimit(root.maxAudioBytes)
              + "  ·  " + root.transcriptionEndpoint
            color: "#93838a"
            font.family: "Adwaita Sans"
            font.pixelSize: 10
            elide: Text.ElideRight
            textFormat: Text.PlainText
          }

          Text {
            visible: root.vaultHasMistralKey
            anchors.right: parent.right
            anchors.rightMargin: 16
            anchors.top: parent.top
            anchors.topMargin: 120
            text: root.deletingKey ? "Retrait…" : "Retirer la clé"
            color: removeKeyMouse.containsMouse ? "#111111" : "#392d40"
            font.family: "Adwaita Sans"
            font.pixelSize: 10
            font.weight: Font.DemiBold
            textFormat: Text.PlainText

            MouseArea {
              id: removeKeyMouse
              anchors.fill: parent
              anchors.margins: -4
              hoverEnabled: true
              cursorShape: Qt.PointingHandCursor
              enabled: !root.deletingKey
              onClicked: root.removeVaultKey()
            }
          }
        }

        // ============================================ Modèle de transcription
        Rectangle {
          id: modelCard
          x: 458
          y: 88
          width: 274
          height: 156
          radius: 16
          color: Qt.rgba(1, 1, 1, 0.40)
          border.width: 1
          border.color: Qt.rgba(0.22, 0.17, 0.25, 0.12)

          Text {
            x: 16
            y: 13
            text: "Modèle de transcription"
            color: "#392d40"
            font.family: "Adwaita Sans"
            font.pixelSize: 13
            font.weight: Font.DemiBold
            textFormat: Text.PlainText
          }

          Column {
            id: modelColumn
            x: 16
            y: 38
            width: parent.width - 32
            spacing: 4

            Repeater {
              model: root.transcriptionModels

              Rectangle {
                id: modelRow
                required property var modelData
                readonly property bool selected: root.transcriptionModel === modelData.id

                width: modelColumn.width
                height: 34
                radius: 10
                color: selected ? Qt.rgba(0.22, 0.17, 0.25, 0.09)
                  : rowMouse.containsMouse ? Qt.rgba(0.22, 0.17, 0.25, 0.05) : "transparent"

                Rectangle {
                  x: 10
                  y: 10
                  width: 14
                  height: 14
                  radius: 7
                  color: "transparent"
                  border.width: 1.4
                  border.color: modelRow.selected ? "#392d40" : Qt.rgba(0.22, 0.17, 0.25, 0.38)

                  Rectangle {
                    visible: modelRow.selected
                    anchors.centerIn: parent
                    width: 6
                    height: 6
                    radius: 3
                    color: "#392d40"
                  }
                }

                Text {
                  x: 32
                  y: 4
                  width: parent.width - 32 - 8
                  text: modelRow.modelData.name
                  color: modelRow.selected ? "#392d40" : "#4f4149"
                  font.family: "Adwaita Sans"
                  font.pixelSize: 12
                  font.weight: modelRow.selected ? Font.DemiBold : Font.Normal
                  elide: Text.ElideRight
                  textFormat: Text.PlainText
                }

                Text {
                  x: 32
                  y: 18
                  width: parent.width - 32 - 8
                  text: modelRow.modelData.id
                  color: "#93838a"
                  font.family: "JetBrainsMono Nerd Font"
                  font.pixelSize: 9
                  elide: Text.ElideRight
                  textFormat: Text.PlainText
                }

                MouseArea {
                  id: rowMouse
                  anchors.fill: parent
                  hoverEnabled: true
                  cursorShape: Qt.PointingHandCursor
                  onClicked: root.selectTranscriptionModel(modelRow.modelData.id)
                }
              }
            }
          }
        }

        // ==================================================== Statistiques
        Text {
          x: 28
          y: 260
          text: "Statistiques"
          color: "#392d40"
          font.family: "Adwaita Sans"
          font.pixelSize: 13
          font.weight: Font.DemiBold
          textFormat: Text.PlainText
        }

        Text {
          anchors.right: parent.right
          anchors.rightMargin: 28
          anchors.top: parent.top
          anchors.topMargin: 263
          text: "7 derniers jours" + (root.lastUpdatedLabel !== "" ? "  ·  maj " + root.lastUpdatedLabel : "")
          color: "#93838a"
          font.family: "Adwaita Sans"
          font.pixelSize: 10
          textFormat: Text.PlainText
        }

        // Tuile : Runs
        Rectangle {
          x: 28
          y: 286
          width: 167
          height: 92
          radius: 14
          color: Qt.rgba(1, 1, 1, 0.34)
          border.width: 1
          border.color: Qt.rgba(0.22, 0.17, 0.25, 0.10)

          Text {
            x: 14
            y: 12
            text: "Runs"
            color: "#8a7a81"
            font.family: "Adwaita Sans"
            font.pixelSize: 11
            font.weight: Font.Medium
            textFormat: Text.PlainText
          }

          Text {
            x: 14
            y: 32
            text: root.backendOnline ? root.fmtNumber(root.usageTotals.runs) : "—"
            color: "#392d40"
            font.family: "Adwaita Sans"
            font.pixelSize: 24
            font.weight: Font.DemiBold
            textFormat: Text.PlainText
          }

          Text {
            x: 14
            y: 68
            width: parent.width - 28
            text: !root.backendOnline ? "backend hors ligne"
              : root.usageTotals.failed > 0
                ? root.fmtNumber(root.usageTotals.failed) + " échec" + (root.usageTotals.failed > 1 ? "s" : "")
                : "7 derniers jours"
            color: "#93838a"
            font.family: "Adwaita Sans"
            font.pixelSize: 10
            elide: Text.ElideRight
            textFormat: Text.PlainText
          }
        }

        // Tuile : Tokens
        Rectangle {
          x: 207
          y: 286
          width: 167
          height: 92
          radius: 14
          color: Qt.rgba(1, 1, 1, 0.34)
          border.width: 1
          border.color: Qt.rgba(0.22, 0.17, 0.25, 0.10)

          Text {
            x: 14
            y: 12
            text: "Tokens"
            color: "#8a7a81"
            font.family: "Adwaita Sans"
            font.pixelSize: 11
            font.weight: Font.Medium
            textFormat: Text.PlainText
          }

          Text {
            x: 14
            y: 32
            text: root.backendOnline
              ? root.fmtCompact((root.usageTotals.inputTokens || 0) + (root.usageTotals.outputTokens || 0))
              : "—"
            color: "#392d40"
            font.family: "Adwaita Sans"
            font.pixelSize: 24
            font.weight: Font.DemiBold
            textFormat: Text.PlainText
          }

          Text {
            x: 14
            y: 68
            width: parent.width - 28
            text: "entrée + sortie"
            color: "#93838a"
            font.family: "Adwaita Sans"
            font.pixelSize: 10
            elide: Text.ElideRight
            textFormat: Text.PlainText
          }
        }

        // Tuile : Latence TTFT
        Rectangle {
          x: 386
          y: 286
          width: 167
          height: 92
          radius: 14
          color: Qt.rgba(1, 1, 1, 0.34)
          border.width: 1
          border.color: Qt.rgba(0.22, 0.17, 0.25, 0.10)

          Text {
            x: 14
            y: 12
            text: "Latence TTFT"
            color: "#8a7a81"
            font.family: "Adwaita Sans"
            font.pixelSize: 11
            font.weight: Font.Medium
            textFormat: Text.PlainText
          }

          Text {
            x: 14
            y: 32
            text: root.backendOnline ? root.fmtMs(root.usageTotals.ttftMsAvg) : "—"
            color: "#392d40"
            font.family: "Adwaita Sans"
            font.pixelSize: 24
            font.weight: Font.DemiBold
            textFormat: Text.PlainText
          }

          Text {
            x: 14
            y: 68
            width: parent.width - 28
            text: (root.backendOnline && root.usageTotals.ttftMsAvg > 0) ? "moyenne 7 jours" : "aucune mesure"
            color: "#93838a"
            font.family: "Adwaita Sans"
            font.pixelSize: 10
            elide: Text.ElideRight
            textFormat: Text.PlainText
          }
        }

        // Tuile : Coût
        Rectangle {
          x: 565
          y: 286
          width: 167
          height: 92
          radius: 14
          color: Qt.rgba(1, 1, 1, 0.34)
          border.width: 1
          border.color: Qt.rgba(0.22, 0.17, 0.25, 0.10)

          Text {
            x: 14
            y: 12
            text: "Coût"
            color: "#8a7a81"
            font.family: "Adwaita Sans"
            font.pixelSize: 11
            font.weight: Font.Medium
            textFormat: Text.PlainText
          }

          Text {
            x: 14
            y: 32
            text: root.backendOnline ? root.fmtCost(root.usageTotals.cost) : "—"
            color: "#392d40"
            font.family: "Adwaita Sans"
            font.pixelSize: 24
            font.weight: Font.DemiBold
            textFormat: Text.PlainText
          }

          Text {
            x: 14
            y: 68
            width: parent.width - 28
            text: "7 derniers jours"
            color: "#93838a"
            font.family: "Adwaita Sans"
            font.pixelSize: 10
            elide: Text.ElideRight
            textFormat: Text.PlainText
          }
        }

        // ==================================================== Activité (7 j)
        Rectangle {
          x: 28
          y: 392
          width: 412
          height: 152
          radius: 16
          color: Qt.rgba(1, 1, 1, 0.34)
          border.width: 1
          border.color: Qt.rgba(0.22, 0.17, 0.25, 0.10)

          Text {
            x: 16
            y: 12
            text: "Activité"
            color: "#392d40"
            font.family: "Adwaita Sans"
            font.pixelSize: 12
            font.weight: Font.DemiBold
            textFormat: Text.PlainText
          }

          Text {
            anchors.right: parent.right
            anchors.rightMargin: 16
            anchors.top: parent.top
            anchors.topMargin: 14
            text: root.backendOnline ? root.fmtCompact(root.chartTotal) + " tokens  ·  7 jours" : "backend hors ligne"
            color: "#93838a"
            font.family: "Adwaita Sans"
            font.pixelSize: 10
            textFormat: Text.PlainText
          }

          Item {
            id: chartArea
            x: 16
            y: 34
            width: parent.width - 32
            height: 106

            Rectangle {
              x: 0
              y: 80
              width: parent.width
              height: 1
              color: Qt.rgba(0.22, 0.17, 0.25, 0.10)
            }

            Row {
              anchors.fill: parent
              visible: root.backendOnline

              Repeater {
                model: root.dailySeries

                Item {
                  required property var modelData
                  width: chartArea.width / 7
                  height: chartArea.height

                  Rectangle {
                    id: barRect
                    anchors.horizontalCenter: parent.horizontalCenter
                    y: 80 - height
                    width: 22
                    radius: 6
                    height: modelData.tokens > 0
                      ? Math.max(8, (modelData.tokens / root.chartMax) * 58)
                      : 3
                    color: modelData.tokens > 0 ? "#392d40" : Qt.rgba(0.22, 0.17, 0.25, 0.14)
                    opacity: modelData.isToday ? 1.0 : 0.82
                  }

                  Text {
                    visible: modelData.tokens > 0
                    anchors.horizontalCenter: parent.horizontalCenter
                    y: 80 - barRect.height - 15
                    text: root.fmtCompact(modelData.tokens)
                    color: "#6e5e66"
                    font.family: "Adwaita Sans"
                    font.pixelSize: 9
                    textFormat: Text.PlainText
                  }

                  Text {
                    anchors.horizontalCenter: parent.horizontalCenter
                    y: 86
                    text: modelData.label
                    color: modelData.isToday ? "#392d40" : "#93838a"
                    font.family: "Adwaita Sans"
                    font.pixelSize: 9
                    font.weight: modelData.isToday ? Font.DemiBold : Font.Normal
                    textFormat: Text.PlainText
                  }
                }
              }
            }

            Text {
              visible: root.backendOnline && root.chartTotal === 0
              anchors.horizontalCenter: parent.horizontalCenter
              y: 28
              text: "Aucune activité enregistrée sur 7 jours"
              color: "#8a7a81"
              font.family: "Adwaita Sans"
              font.pixelSize: 10
              textFormat: Text.PlainText
            }

            Text {
              visible: !root.backendOnline
              anchors.centerIn: parent
              text: "Backend hors ligne"
              color: "#8a7a81"
              font.family: "Adwaita Sans"
              font.pixelSize: 11
              textFormat: Text.PlainText
            }
          }
        }

        // ==================================================== Système
        Rectangle {
          x: 458
          y: 392
          width: 274
          height: 152
          radius: 16
          color: Qt.rgba(1, 1, 1, 0.34)
          border.width: 1
          border.color: Qt.rgba(0.22, 0.17, 0.25, 0.10)

          Text {
            x: 16
            y: 12
            text: "Système"
            color: "#392d40"
            font.family: "Adwaita Sans"
            font.pixelSize: 12
            font.weight: Font.DemiBold
            textFormat: Text.PlainText
          }

          // Ligne 1 : workspace
          Item {
            x: 16
            y: 36
            width: 56
            height: 40

            Text {
              text: "Agents"
              color: "#8a7a81"
              font.family: "Adwaita Sans"
              font.pixelSize: 10
              textFormat: Text.PlainText
            }

            Text {
              y: 14
              text: root.backendOnline ? root.fmtNumber(root.backendCounts.agents) : "—"
              color: "#392d40"
              font.family: "Adwaita Sans"
              font.pixelSize: 18
              font.weight: Font.DemiBold
              textFormat: Text.PlainText
            }
          }

          Item {
            x: 77
            y: 36
            width: 56
            height: 40

            Text {
              text: "Threads"
              color: "#8a7a81"
              font.family: "Adwaita Sans"
              font.pixelSize: 10
              textFormat: Text.PlainText
            }

            Text {
              y: 14
              text: root.backendOnline ? root.fmtNumber(root.backendCounts.threads) : "—"
              color: "#392d40"
              font.family: "Adwaita Sans"
              font.pixelSize: 18
              font.weight: Font.DemiBold
              textFormat: Text.PlainText
            }
          }

          Item {
            x: 138
            y: 36
            width: 56
            height: 40

            Text {
              text: "Routines"
              color: "#8a7a81"
              font.family: "Adwaita Sans"
              font.pixelSize: 10
              textFormat: Text.PlainText
            }

            Text {
              y: 14
              text: root.backendOnline ? root.fmtNumber(root.backendCounts.routines) : "—"
              color: "#392d40"
              font.family: "Adwaita Sans"
              font.pixelSize: 18
              font.weight: Font.DemiBold
              textFormat: Text.PlainText
            }
          }

          Item {
            x: 199
            y: 36
            width: 56
            height: 40

            Text {
              text: "Actifs"
              color: "#8a7a81"
              font.family: "Adwaita Sans"
              font.pixelSize: 10
              textFormat: Text.PlainText
            }

            Text {
              y: 14
              text: root.backendOnline ? root.fmtNumber(root.backendCounts.activeRuns) : "—"
              color: "#392d40"
              font.family: "Adwaita Sans"
              font.pixelSize: 18
              font.weight: Font.DemiBold
              textFormat: Text.PlainText
            }
          }

          Rectangle {
            x: 16
            y: 85
            width: 242
            height: 1
            color: Qt.rgba(0.22, 0.17, 0.25, 0.10)
          }

          // Ligne 2 : API vocale + mémoire
          Item {
            x: 16
            y: 98
            width: 80
            height: 42

            Text {
              text: "Appels vocaux"
              color: "#8a7a81"
              font.family: "Adwaita Sans"
              font.pixelSize: 10
              textFormat: Text.PlainText
            }

            Text {
              y: 14
              text: root.backendOnline ? root.fmtNumber(root.audioCalls) : "—"
              color: "#392d40"
              font.family: "Adwaita Sans"
              font.pixelSize: 17
              font.weight: Font.DemiBold
              textFormat: Text.PlainText
            }
          }

          Item {
            x: 98
            y: 98
            width: 80
            height: 42

            Text {
              text: "Latence"
              color: "#8a7a81"
              font.family: "Adwaita Sans"
              font.pixelSize: 10
              textFormat: Text.PlainText
            }

            Text {
              y: 14
              text: root.backendOnline ? root.fmtMs(root.audioAvgMs) : "—"
              color: "#392d40"
              font.family: "Adwaita Sans"
              font.pixelSize: 17
              font.weight: Font.DemiBold
              textFormat: Text.PlainText
            }
          }

          Item {
            x: 180
            y: 98
            width: 78
            height: 42

            Text {
              text: "Mémoire"
              color: "#8a7a81"
              font.family: "Adwaita Sans"
              font.pixelSize: 10
              textFormat: Text.PlainText
            }

            Text {
              y: 14
              text: root.backendOnline ? root.fmtBytes(root.rssBytes) : "—"
              color: "#392d40"
              font.family: "Adwaita Sans"
              font.pixelSize: 17
              font.weight: Font.DemiBold
              textFormat: Text.PlainText
            }
          }
        }

        // ---------------------------------------------------------- pied
        Rectangle {
          x: 28
          y: 562
          width: card.width - 56
          height: 1
          color: Qt.rgba(0.22, 0.17, 0.25, 0.12)
        }

        Item {
          x: 28
          y: 566
          width: card.width - 56
          height: 52

          Text {
            anchors.left: parent.left
            anchors.verticalCenter: parent.verticalCenter
            width: parent.width - saveButton.width - 16
            text: "Super + Shift + Alt + S  ·  afficher/masquer le widget"
            color: "#97878e"
            font.family: "Adwaita Sans"
            font.pixelSize: 11
            elide: Text.ElideRight
            textFormat: Text.PlainText
          }

          Rectangle {
            id: saveButton
            anchors.right: parent.right
            anchors.verticalCenter: parent.verticalCenter
            width: 122
            height: 36
            radius: 18
            color: root.saving ? "#5d5062" : saveMouse.containsMouse ? "#000000" : "#19171b"

            Text {
              anchors.centerIn: parent
              text: root.saving ? "Enregistrement…" : "Enregistrer"
              color: "#fbf4f0"
              font.family: "Adwaita Sans"
              font.pixelSize: 12
              font.weight: Font.DemiBold
              textFormat: Text.PlainText
            }

            MouseArea {
              id: saveMouse
              anchors.fill: parent
              enabled: !root.saving
              hoverEnabled: true
              cursorShape: root.saving ? Qt.ArrowCursor : Qt.PointingHandCursor
              onClicked: root.saveAll()
            }
          }
        }
      }
    }
  }
}
