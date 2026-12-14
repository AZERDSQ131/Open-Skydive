import QtQuick
import QtQuick.Controls
import QtQuick.Effects
import QtQuick.Shapes
import Quickshell
import Quickshell.Io
import Quickshell.Wayland
import qs.Commons as Commons
import qs.Ui

// Skydive HUD : petit logo fixe + pastille "Listening" + fenêtre de sélection
// des modèles (IA et transcription en direct). Le tout vit dans une unique
// surface layer-shell ; aucune fenêtre cliente n'est créée.
Item {
  id: root

  property var shell: null

  // État du widget
  property bool listening: true
  property bool settingsOpen: false
  property bool widgetHidden: false

  // Sélections persistées dans ~/.config/skydive/settings.json
  property string aiModel: "opencode-go/deepseek-v4.1-flash"
  property string transcriptionModel: "voxtral-mini-transcribe-3"
  readonly property string configDir: (Quickshell.env("XDG_CONFIG_HOME") || (Quickshell.env("HOME") + "/.config")) + "/skydive"
  readonly property string configPath: configDir + "/settings.json"

  // Catalogue des modèles
  property var aiModels: []
  property var providers: ["Tous"]
  property string providerFilter: "Tous"
  property string searchText: ""
  property var filteredModels: []
  property bool modelsLoaded: false
  property bool modelsFromCli: false
  property string savedNotice: ""

  // Catalogue local de secours si `opencode models` n'est pas disponible.
  readonly property var fallbackAiModels: [
    { id: "opencode-go/deepseek-v4.1-flash", provider: "opencode-go", name: "deepseek-v4.1-flash" },
    { id: "opencode-go/claude-haiku-5-5", provider: "opencode-go", name: "claude-haiku-5-5" },
    { id: "opencode-go/gpt-5.6-luna", provider: "opencode-go", name: "gpt-5.6-luna" },
    { id: "opencode-go/gemini-4-argon", provider: "opencode-go", name: "gemini-4-argon" },
    { id: "mistral/mistral-large-latest", provider: "mistral", name: "mistral-large-latest" },
    { id: "mistral/voxtral-small-latest", provider: "mistral", name: "voxtral-small-latest" },
    { id: "opencode/big-pickle", provider: "opencode", name: "big-pickle" },
    { id: "deepseek/deepseek-v4-pro", provider: "deepseek", name: "deepseek-v4-pro" }
  ]

  // Modèles de transcription temps réel exposés par le backend Skydive (Mistral Voxtral).
  readonly property var transcriptionModels: [
    {
      id: "voxtral-mini-transcribe-3",
      name: "Voxtral Mini Transcribe 3",
      hint: "Rapide et précis, recommandé pour le temps réel"
    },
    {
      id: "voxtral-small-transcribe-3",
      name: "Voxtral Small Transcribe 3",
      hint: "Qualité supérieure, un peu plus lent"
    },
    {
      id: "voxtral-mini-latest",
      name: "Voxtral Mini (latest)",
      hint: "Alias historique, compatibilité"
    }
  ]

  // Dimensions du widget flottant (identiques à la version validée).
  readonly property int widgetWidth: 168
  readonly property int widgetHeight: 172
  readonly property int logoSize: 94
  readonly property int logoY: 36
  readonly property int pillWidth: 138
  readonly property int pillHeight: 44
  readonly property int pillY: 112

  // ------------------------------------------------------------------ actions

  function applySettingsText(raw) {
    var parsed = null
    try { parsed = JSON.parse(String(raw || "")) } catch (e) { parsed = null }
    if (!parsed || typeof parsed !== "object") return
    if (typeof parsed.aiModel === "string" && parsed.aiModel.trim() !== "")
      root.aiModel = parsed.aiModel.trim()
    if (typeof parsed.transcriptionModel === "string" && parsed.transcriptionModel.trim() !== "")
      root.transcriptionModel = parsed.transcriptionModel.trim()
    root.widgetHidden = parsed.widgetHidden === true
    if (root.widgetHidden) root.settingsOpen = false
  }

  function persist() {
    settingsFile.setText(JSON.stringify({
      aiModel: root.aiModel,
      transcriptionModel: root.transcriptionModel,
      widgetHidden: root.widgetHidden
    }, null, 2) + "\n")
  }

  function flashSaved() {
    root.savedNotice = "Enregistré"
    savedNoticeTimer.restart()
  }

  function selectAiModel(id) {
    var value = String(id || "")
    if (root.aiModel === value) return
    root.aiModel = value
    root.persist()
    root.flashSaved()
  }

  function selectTranscriptionModel(id) {
    var value = String(id || "")
    if (root.transcriptionModel === value) return
    root.transcriptionModel = value
    root.persist()
    root.flashSaved()
  }

  function openSettings() {
    root.settingsOpen = true
    if (!modelsProcess.running) modelsProcess.running = true
    Qt.callLater(function() {
      if (root.settingsOpen) {
        keyScope.forceActiveFocus()
        root.revealSelectedModel()
      }
    })
  }

  function closeSettings() {
    root.settingsOpen = false
  }

  function toggleSettings() {
    if (root.settingsOpen) root.closeSettings()
    else root.openSettings()
  }

  function toggleWidget() {
    root.widgetHidden = !root.widgetHidden
    if (root.widgetHidden) root.settingsOpen = false
    root.persist()
    root.flashSaved()
  }

  function setWidgetHidden(hidden) {
    root.widgetHidden = hidden === true
    if (root.widgetHidden) root.settingsOpen = false
    root.persist()
    root.flashSaved()
  }

  // ------------------------------------------------------------ modèle listing

  function rebuildFiltered() {
    var query = root.searchText.trim().toLowerCase()
    var out = []
    for (var i = 0; i < root.aiModels.length; i++) {
      var m = root.aiModels[i]
      if (root.providerFilter !== "Tous" && m.provider !== root.providerFilter) continue
      if (query !== "" && String(m.id).toLowerCase().indexOf(query) === -1) continue
      out.push(m)
    }
    root.filteredModels = out
  }

  function revealSelectedModel() {
    if (!modelList || root.filteredModels.length === 0) return
    for (var i = 0; i < root.filteredModels.length; i++) {
      if (root.filteredModels[i].id === root.aiModel) {
        modelList.positionViewAtIndex(i, ListView.Center)
        return
      }
    }
    modelList.contentY = 0
  }

  function applyModels(raw) {
    var lines = String(raw || "").split("\n")
    var seen = ({})
    var out = []
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].trim()
      if (!line || line.indexOf("/") <= 0) continue
      if (seen[line]) continue
      seen[line] = true
      var slash = line.indexOf("/")
      out.push({
        id: line,
        provider: line.slice(0, slash),
        name: line.slice(slash + 1)
      })
    }
    root.modelsFromCli = out.length > 0
    if (out.length === 0) out = root.fallbackAiModels.slice()

    var order = ["opencode-go", "mistral", "opencode", "deepseek"]
    out.sort(function(a, b) {
      var ia = order.indexOf(a.provider)
      var ib = order.indexOf(b.provider)
      if (ia < 0) ia = 99
      if (ib < 0) ib = 99
      if (ia !== ib) return ia - ib
      if (a.provider !== b.provider) return a.provider.localeCompare(b.provider)
      return a.name.localeCompare(b.name)
    })

    var providerList = ["Tous"]
    for (var j = 0; j < out.length; j++) {
      if (providerList.indexOf(out[j].provider) === -1) providerList.push(out[j].provider)
    }
    root.aiModels = out
    root.providers = providerList
    root.modelsLoaded = true
    root.rebuildFiltered()
    Qt.callLater(root.revealSelectedModel)
  }

  // ------------------------------------------------------------------ services

  Process {
    id: ensureDirProcess
    command: ["mkdir", "-p", root.configDir]
    onExited: {
      settingsFile.reload()
      if (!modelsProcess.running) modelsProcess.running = true
    }
  }

  Process {
    id: modelsProcess
    command: ["opencode", "models"]
    stdout: StdioCollector {
      waitForEnd: true
      onStreamFinished: root.applyModels(text)
    }
    stderr: StdioCollector {
      waitForEnd: true
    }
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
    id: savedNoticeTimer
    interval: 1800
    repeat: false
    onTriggered: root.savedNotice = ""
  }

  Commons.ShellIpc {
    target: "skydive.logo"
    function toggleWidget(): void { root.toggleWidget() }
    function showWidget(): void { root.setWidgetHidden(false) }
    function hideWidget(): void { root.setWidgetHidden(true) }
    function openSettings(): void { root.openSettings() }
    function closeSettings(): void { root.closeSettings() }
    function toggleSettings(): void { root.toggleSettings() }
    function selectAiModel(id: string): void { root.selectAiModel(id) }
    function selectTranscriptionModel(id: string): void { root.selectTranscriptionModel(id) }
    function status(): string {
      return JSON.stringify({
        widgetHidden: root.widgetHidden,
        settingsOpen: root.settingsOpen,
        listening: root.listening,
        aiModel: root.aiModel,
        transcriptionModel: root.transcriptionModel
      })
    }
  }

  Component.onCompleted: {
    ensureDirProcess.running = true
  }

  // ------------------------------------------------------- widget flottant

  Variants {
    model: Quickshell.screens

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
            anchors.leftMargin: 15
            anchors.verticalCenter: parent.verticalCenter
            text: root.listening ? "Listening" : "Paused"
            color: "#392d40"
            font.family: "Adwaita Sans"
            font.pixelSize: 16
            font.weight: Font.DemiBold
            textFormat: Text.PlainText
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
              onClicked: root.listening = !root.listening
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

  // --------------------------------------------------- fenêtre de sélection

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
            if (root.settingsOpen) {
              keyScope.forceActiveFocus()
              root.revealSelectedModel()
            }
          })
        } else {
          searchField.focus = false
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

      // Carte principale : neutre, plate, sans dégradé coloré.
      Rectangle {
        id: card
        width: 690
        height: 604
        anchors.centerIn: parent
        radius: 20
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
        Text {
          x: 28
          y: 21
          text: "Modèles"
          color: "#392d40"
          font.family: "Adwaita Sans"
          font.pixelSize: 20
          font.weight: Font.DemiBold
          textFormat: Text.PlainText
        }

        Text {
          x: 28
          y: 48
          text: "Modèle d'IA et transcription en direct"
          color: "#7d6d75"
          font.family: "Adwaita Sans"
          font.pixelSize: 12
          textFormat: Text.PlainText
        }

        Rectangle {
          id: closeButton
          x: card.width - 26 - 30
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

        Rectangle {
          x: 28
          y: 78
          width: card.width - 56
          height: 1
          color: Qt.rgba(0.22, 0.17, 0.25, 0.12)
        }

        // ------------------------------------------------------ colonne IA
        Item {
          id: aiColumn
          x: 28
          y: 94
          width: 380
          height: 430

          Text {
            x: 0
            y: 0
            text: "Modèle d'IA"
            color: "#392d40"
            font.family: "Adwaita Sans"
            font.pixelSize: 13
            font.weight: Font.DemiBold
            textFormat: Text.PlainText
          }

          Text {
            anchors.right: parent.right
            anchors.baseline: parent.top
            anchors.baselineOffset: 15
            text: root.filteredModels.length + (root.filteredModels.length > 1 ? " modèles" : " modèle")
            color: "#93838a"
            font.family: "Adwaita Sans"
            font.pixelSize: 11
            textFormat: Text.PlainText
          }

          // Recherche
          TextField {
            id: searchField
            x: 0
            y: 28
            width: parent.width
            height: 36
            placeholderText: "Rechercher un modèle…"
            placeholderTextColor: "#9b8b92"
            color: "#392d40"
            font.family: "Adwaita Sans"
            font.pixelSize: 13
            selectByMouse: true
            selectionColor: Qt.rgba(0.22, 0.17, 0.24, 0.18)
            selectedTextColor: "#392d40"
            leftPadding: 14
            rightPadding: 34
            verticalAlignment: TextInput.AlignVCenter

            background: Rectangle {
              radius: 10
              color: Qt.rgba(1, 1, 1, 0.42)
              border.width: 1
              border.color: searchField.activeFocus ? "#392d40" : Qt.rgba(0.22, 0.17, 0.25, 0.16)
            }

            onTextChanged: {
              root.searchText = text
              root.rebuildFiltered()
            }

            Keys.onEscapePressed: function(event) {
              root.closeSettings()
              event.accepted = true
            }
          }

          Rectangle {
            visible: searchField.text.length > 0
            x: searchField.width - 28
            y: searchField.y + 8
            width: 20
            height: 20
            radius: 10
            color: clearMouse.containsMouse ? Qt.rgba(0.22, 0.17, 0.25, 0.09) : "transparent"

            Text {
              anchors.centerIn: parent
              text: "✕"
              color: "#7d6d75"
              font.family: "Adwaita Sans"
              font.pixelSize: 10
            }

            MouseArea {
              id: clearMouse
              anchors.fill: parent
              hoverEnabled: true
              cursorShape: Qt.PointingHandCursor
              onClicked: searchField.text = ""
            }
          }

          // Filtres par fournisseur
          Row {
            id: providerRow
            x: 0
            y: 74
            spacing: 6

            Repeater {
              model: root.providers

              Rectangle {
                id: chip
                required property var modelData
                readonly property string providerName: String(modelData)
                readonly property bool active: root.providerFilter === providerName

                width: chipText.implicitWidth + 22
                height: 26
                radius: 13
                color: active ? "#392d40" : chipMouse.containsMouse ? Qt.rgba(0.22, 0.17, 0.25, 0.06) : "transparent"
                border.width: 1
                border.color: active ? "#392d40" : Qt.rgba(0.22, 0.17, 0.25, 0.18)

                Text {
                  id: chipText
                  anchors.centerIn: parent
                  text: chip.providerName
                  color: chip.active ? "#fbf4f0" : "#786970"
                  font.family: "Adwaita Sans"
                  font.pixelSize: 11
                  font.weight: chip.active ? Font.DemiBold : Font.Normal
                  textFormat: Text.PlainText
                }

                MouseArea {
                  id: chipMouse
                  anchors.fill: parent
                  hoverEnabled: true
                  cursorShape: Qt.PointingHandCursor
                  onClicked: {
                    root.providerFilter = chip.providerName
                    root.rebuildFiltered()
                    Qt.callLater(root.revealSelectedModel)
                  }
                }
              }
            }
          }

          // Liste des modèles
          Rectangle {
            id: listFrame
            x: 0
            y: 110
            width: parent.width
            height: parent.height - 110
            radius: 12
            color: Qt.rgba(1, 1, 1, 0.36)
            border.width: 1
            border.color: Qt.rgba(0.22, 0.17, 0.25, 0.11)
            clip: true

            ListView {
              id: modelList
              anchors.left: parent.left
              anchors.right: parent.right
              anchors.top: parent.top
              anchors.bottom: parent.bottom
              anchors.leftMargin: 5
              anchors.rightMargin: 11
              anchors.topMargin: 5
              anchors.bottomMargin: 5
              clip: true
              spacing: 2
              boundsBehavior: Flickable.StopAtBounds
              model: root.filteredModels

              delegate: Rectangle {
                id: modelRow
                required property var modelData
                required property int index
                readonly property bool selected: root.aiModel === modelData.id

                width: modelList.width
                height: 38
                radius: 8
                color: selected ? Qt.rgba(0.22, 0.17, 0.25, 0.10) : rowMouse.containsMouse ? Qt.rgba(0.22, 0.17, 0.25, 0.055) : "transparent"

                Text {
                  id: modelName
                  anchors.left: parent.left
                  anchors.leftMargin: 12
                  anchors.verticalCenter: parent.verticalCenter
                  width: parent.width - 12 - providerLabel.width - (modelRow.selected ? 40 : 22)
                  text: modelRow.modelData.name
                  color: modelRow.selected ? "#392d40" : "#4f4149"
                  font.family: "Adwaita Sans"
                  font.pixelSize: 13
                  font.weight: modelRow.selected ? Font.DemiBold : Font.Normal
                  elide: Text.ElideRight
                  textFormat: Text.PlainText
                }

                Text {
                  id: providerLabel
                  anchors.right: parent.right
                  anchors.rightMargin: modelRow.selected ? 32 : 12
                  anchors.verticalCenter: parent.verticalCenter
                  text: root.providerFilter === "Tous" ? modelRow.modelData.provider : ""
                  color: "#94848b"
                  font.family: "JetBrainsMono Nerd Font"
                  font.pixelSize: 10
                  textFormat: Text.PlainText
                }

                Rectangle {
                  visible: modelRow.selected
                  anchors.right: parent.right
                  anchors.rightMargin: 10
                  anchors.verticalCenter: parent.verticalCenter
                  width: 18
                  height: 18
                  radius: 9
                  color: "#392d40"

                  Text {
                    anchors.centerIn: parent
                    text: "✓"
                    color: "#fbf4f0"
                    font.family: "Adwaita Sans"
                    font.pixelSize: 11
                    font.bold: true
                  }
                }

                MouseArea {
                  id: rowMouse
                  anchors.fill: parent
                  hoverEnabled: true
                  cursorShape: Qt.PointingHandCursor
                  onClicked: root.selectAiModel(modelRow.modelData.id)
                }
              }
            }

            Text {
              visible: root.filteredModels.length === 0
              anchors.centerIn: parent
              text: root.modelsLoaded ? "Aucun modèle trouvé" : "Chargement des modèles…"
              color: "#8b7b82"
              font.family: "Adwaita Sans"
              font.pixelSize: 12
              textFormat: Text.PlainText
            }

            // Barre de défilement fine
            Rectangle {
              visible: modelList.contentHeight > modelList.height
              x: parent.width - 8
              y: 8
              width: 3
              height: parent.height - 16
              radius: 1.5
              color: Qt.rgba(0.22, 0.17, 0.25, 0.08)

              Rectangle {
                width: parent.width
                height: Math.max(26, parent.height * modelList.height / Math.max(1, modelList.contentHeight))
                radius: 1.5
                color: Qt.rgba(0.22, 0.17, 0.25, 0.28)
                y: Math.max(0, Math.min(parent.height - height,
                  (modelList.contentY / Math.max(1, modelList.contentHeight - modelList.height)) * (parent.height - height)))
              }
            }
          }
        }

        // ------------------------------------------- colonne transcription
        Item {
          id: transcriptionColumn
          x: 430
          y: 94
          width: 232
          height: 430

          Text {
            x: 0
            y: 0
            text: "Transcription en direct"
            color: "#392d40"
            font.family: "Adwaita Sans"
            font.pixelSize: 13
            font.weight: Font.DemiBold
            textFormat: Text.PlainText
          }

          Column {
            x: 0
            y: 28
            width: parent.width
            spacing: 10

            Repeater {
              model: root.transcriptionModels

              Rectangle {
                id: transcriptionCard
                required property var modelData
                readonly property bool selected: root.transcriptionModel === modelData.id

                width: transcriptionColumn.width
                height: 112
                radius: 12
                color: selected ? Qt.rgba(1, 1, 1, 0.56) : cardMouse.containsMouse ? Qt.rgba(1, 1, 1, 0.36) : Qt.rgba(1, 1, 1, 0.24)
                border.width: 1
                border.color: selected ? "#392d40" : cardMouse.containsMouse ? Qt.rgba(0.22, 0.17, 0.25, 0.26) : Qt.rgba(0.22, 0.17, 0.25, 0.13)

                Rectangle {
                  x: 14
                  y: 15
                  width: 16
                  height: 16
                  radius: 8
                  color: "transparent"
                  border.width: 1.5
                  border.color: transcriptionCard.selected ? "#392d40" : Qt.rgba(0.22, 0.17, 0.25, 0.42)

                  Rectangle {
                    visible: transcriptionCard.selected
                    anchors.centerIn: parent
                    width: 8
                    height: 8
                    radius: 4
                    color: "#392d40"
                  }
                }

                Text {
                  x: 38
                  y: 12
                  width: parent.width - 38 - 12
                  text: transcriptionCard.modelData.name
                  color: transcriptionCard.selected ? "#392d40" : "#4f4149"
                  font.family: "Adwaita Sans"
                  font.pixelSize: 13
                  font.weight: Font.DemiBold
                  elide: Text.ElideRight
                  textFormat: Text.PlainText
                }

                Text {
                  x: 38
                  y: 32
                  width: parent.width - 38 - 12
                  text: transcriptionCard.modelData.id
                  color: transcriptionCard.selected ? "#6e5e66" : "#93838a"
                  font.family: "JetBrainsMono Nerd Font"
                  font.pixelSize: 10
                  elide: Text.ElideRight
                  textFormat: Text.PlainText
                }

                Text {
                  x: 14
                  y: 57
                  width: parent.width - 28
                  text: transcriptionCard.modelData.hint
                  color: transcriptionCard.selected ? "#5d4f56" : "#7f7077"
                  font.family: "Adwaita Sans"
                  font.pixelSize: 11
                  lineHeight: 1.05
                  wrapMode: Text.WordWrap
                  textFormat: Text.PlainText
                }

                MouseArea {
                  id: cardMouse
                  anchors.fill: parent
                  hoverEnabled: true
                  cursorShape: Qt.PointingHandCursor
                  onClicked: root.selectTranscriptionModel(transcriptionCard.modelData.id)
                }
              }
            }
          }

        }

        Text {
          x: 430
          y: 500
          width: 232
          text: root.modelsFromCli ? "Flux audio temps réel · Mistral Voxtral" : "Liste locale · OpenCode indisponible"
          color: "#93838a"
          font.family: "Adwaita Sans"
          font.pixelSize: 10
          elide: Text.ElideRight
          textFormat: Text.PlainText
        }

        Rectangle {
          x: 28
          y: 540
          width: card.width - 56
          height: 1
          color: Qt.rgba(0.22, 0.17, 0.25, 0.12)
        }

        // ---------------------------------------------------------- pied
        Item {
          x: 28
          y: 546
          width: card.width - 56
          height: 54

          Text {
            anchors.left: parent.left
            anchors.verticalCenter: parent.verticalCenter
            width: parent.width - footerButtons.width - 16
            text: root.savedNotice !== ""
              ? "✓  " + root.savedNotice
              : "Super + Shift + Alt + S  ·  afficher/masquer le widget"
            color: root.savedNotice !== "" ? "#392d40" : "#97878e"
            font.family: "Adwaita Sans"
            font.pixelSize: 11
            font.weight: root.savedNotice !== "" ? Font.DemiBold : Font.Normal
            elide: Text.ElideRight
            textFormat: Text.PlainText
          }

          Row {
            id: footerButtons
            anchors.right: parent.right
            anchors.verticalCenter: parent.verticalCenter
            spacing: 8

            Rectangle {
              id: toggleWidgetButton
              width: 152
              height: 36
              radius: 18
              color: toggleWidgetMouse.containsMouse ? Qt.rgba(0.22, 0.17, 0.25, 0.07) : "transparent"
              border.width: 1
              border.color: toggleWidgetMouse.containsMouse ? Qt.rgba(0.22, 0.17, 0.25, 0.32) : Qt.rgba(0.22, 0.17, 0.25, 0.20)

              Text {
                anchors.centerIn: parent
                text: root.widgetHidden ? "Afficher le widget" : "Masquer le widget"
                color: "#392d40"
                font.family: "Adwaita Sans"
                font.pixelSize: 12
                font.weight: Font.DemiBold
                textFormat: Text.PlainText
              }

              MouseArea {
                id: toggleWidgetMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: root.toggleWidget()
              }
            }

            Rectangle {
              id: hideWindowButton
              width: 96
              height: 36
              radius: 18
              color: hideMouse.containsMouse ? "#000000" : "#19171b"

              Text {
                anchors.centerIn: parent
                text: "Masquer"
                color: "#fbf4f0"
                font.family: "Adwaita Sans"
                font.pixelSize: 12
                font.weight: Font.DemiBold
                textFormat: Text.PlainText
              }

              MouseArea {
                id: hideMouse
                anchors.fill: parent
                hoverEnabled: true
                cursorShape: Qt.PointingHandCursor
                onClicked: root.closeSettings()
              }
            }
          }
        }
      }
    }
  }
}
