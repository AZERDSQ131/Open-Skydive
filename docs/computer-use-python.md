# Computer use en Python — vers un système universel

> Recherche documentaire réalisée le **14 décembre 2026**.
> Objectif : comprendre l'écosystème « computer use » en Python et définir une architecture universelle (Linux / macOS / Windows / navigateur) exploitable dans un backend d'agents comme Skydive.
> Les versions, scores et APIs évoluent vite : les sources sont listées en fin de document.

---

## 1. Résumé exécutif

- **Computer use** = un agent qui opère une interface graphique en boucle fermée : il **observe** l'écran (capture + arbre d'accessibilité), **décide** d'une action (modèle de vision/langage ou règles), **agit** (souris, clavier, APIs sémantiques) puis **vérifie** l'état obtenu.
- **Il n'existe pas de bibliothèque Python unique, fiable et maintenue qui fasse tout, partout.** PyAutoGUI, le classique, n'a pas publié de version depuis mai 2023 et ne supporte toujours pas Wayland (issue #111 ouverte depuis 2016). Les projets sérieux de 2026 séparent le **driver d'automatisation** (par OS/session) de la **boucle agent** (modèle + planification).
- **Le « système universel » se construit par couches** :
  1. un **contrat de backend** minimal et stable (`screenshot`, `snapshot`, `click`, `type_text`, `press_key`, `scroll`, `drag`, `list_windows`, `verify`) ;
  2. des **backends par plateforme** : AT-SPI2 + portail/libei/wlr-protocols/X11 sur Linux, UI Automation + SendInput sur Windows, AX + CGEvent sur macOS, **CDP/Playwright pour le web** (le web ne doit pas passer par des pixels quand le DOM est disponible) ;
  3. une **perception unifiée** : arbre d'accessibilité d'abord, pixels/OCR/grounding visuel en repli (OmniParser, Set-of-Marks) ;
  4. une **boucle agent** avec vérification systématique de la postcondition, actions par élément plutôt que par coordonnées quand c'est possible ;
  5. une **couche de sécurité** : approbation humaine des actions irréversibles, sandbox VM/conteneur, refus explicites jamais contournés.
- **Choix pragmatique 2026** :
  - **Driver universel prêt à l'emploi** : `cua-driver` (projet trycua/cua, cœur Rust, MCP + CLI + SDK Python `cua-driver`), déjà installé sur cette machine en **0.73.0** (Linux aarch64). Il couvre macOS, Windows et Linux (X11/XWayland/Wayland), expose arbre d'accessibilité, captures, actions par `element_token`, scripts, vérification et enregistrement.
  - **Bibliothèques Python natives à considérer** selon le besoin : `xa11y` (sélecteurs type CSS sur l'arbre d'accessibilité, Rust + binding Python), `touchpoint-py` (AT-SPI2/UIA/AX + CDP + serveur MCP), `pyguitest` (GPL, très large couverture Wayland/X11/Windows/macOS, `gui.supports(...)`), `locum` (alpha, sélecteurs et fallback pixels), `computeruseprotocol` (protocole CUP, arbre + actions + MCP).
  - **Framework agent** : `Agent-S` (`pip install gui-agents`), `cua-agent` de trycua, ou une boucle maison au-dessus des SDK Anthropic / OpenAI / Gemini.
  - **Modèles** : Anthropic `computer_toolset_20260801` / `computer_20251124`, OpenAI `ComputerToolset`, Gemini `ComputerUse` (coordonnées normalisées 0–999), ou open-source (UI-TARS-1.5-7B comme modèle de grounding, OmniParser comme parseur d'écran).
- **Pas de magie** : le « universel » tient à l'abstraction et à la **détection de capacités** (`supports()` / `doctor`). Un backend doit dire ce qu'il sait faire et refuser proprement le reste, pas se rabattre silencieusement sur une méthode qui n'atteint pas la cible.

---

## 2. Ce que recouvre « computer use »

Un système de computer use complet comporte cinq responsabilités :

| Étage | Rôle | Exemples concrets |
|---|---|---|
| **Perception** | Voir l'état de l'interface | capture d'écran, arbre d'accessibilité, DOM/CDP, OCR, détection d'éléments (OmniParser) |
| **Grounding** | Transformer « le bouton Enregistrer » ou une intention en cible exécutable | localisateur sémantique (`button[name='Save']`), élément étiqueté `[e17]`, boîte englobante, coordonnées |
| **Action** | Exécuter souris/clavier/API | `click`, `type`, `key`, `scroll`, `drag`, `set_value`, `invoke` |
| **Vérification** | Prouver que l'action a produit l'effet attendu | relire l'état, diff des changements, `verify_state`, postcondition métier |
| **Politique / sécurité** | Encadrer ce qui est permis | approbation humaine, sandbox, allowlist, journalisation, refus du consentement |

Le terme **Computer-Use 2.0** (employé par Cua) ajoute l'idée que l'agent doit pouvoir **passer d'un outil à l'autre dans une même tâche** : code/API/CLI quand c'est plus fiable, interface graphique quand l'application n'expose pas d'API.

---

## 3. Sous le capot : les couches à abstraire

### 3.1 Perception

#### Capture d'écran

| Plateforme | Mécanismes | Remarques |
|---|---|---|
| **Linux X11 / XWayland** | `XGetImage`, `mss`, `python-xlib` ; `mss` reste simple et rapide | XWayland ne voit que les clients X, pas les surfaces Wayland natives |
| **Linux Wayland** | portail `xdg-desktop-portal` **ScreenCast** (+ PipeWire) ou **Screenshot** ; `grim` (wlroots : Hyprland, Sway, niri) ; `hyprctl` (Hyprland) ; extension GNOME Shell ; capture KWin (supportée par cua-driver sur KDE) | Le portail peut demander un consentement ; Hyprland n'implémente pas le portail RemoteDesktop pour l'entrée (voir 3.2) ; `surface_identity_unproven` = capture non attestée, ne pas inventer de coordonnées |
| **Windows** | GDI `BitBlt`, `PrintWindow` (fenêtre non occultée), Windows Graphics Capture | `pywinauto`/`mss`/`cua-driver` |
| **macOS** | ScreenCaptureKit, `screencapture -l` (fenêtre), permissions **Screen Recording** | `screencapture` est fourni par l'OS |
| **Navigateur** | Playwright `screenshot`, CDP `Page.captureScreenshot` | Préférer le DOM pour l'action, la capture pour le visuel |

Points d'attention universels :

- **HiDPI / mise à l'échelle** : les points logiques (macOS, Wayland) ne sont pas les pixels de l'image. Toujours conserver `largeur x hauteur` de l'image, la taille réelle de l'écran et le **facteur d'échelle** ; convertir avant d'agir.
- **Captures redimensionnées** : ne jamais déduire des coordonnées d'un aperçu non attesté. cua-driver plafonne par défaut les captures à ~1,15 Mpx (côté long ≤ 1568 px) et expose `frame_scale` / `screenshot_original_width` pour remapper les clics ; `zoom` permet de lire les petits contrôles.
- **Multi-écrans / fenêtre ciblée** : distinguer « bureau entier » et « fenêtre exacte ». Une capture de fenêtre ne contient ni les dialogues transitoires ni les menus ; cua-driver expose `dialogs` et `popups` séparément.

#### Arbre d'accessibilité (la voie sémantique)

| Plateforme | API | Accès Python |
|---|---|---|
| Linux | **AT-SPI2** (D-Bus) | `pyatspi` / PyGObject, ou natif (zbus) dans cua-driver ; `atspi` via pyguitest/xa11y/touchpoint/CUP |
| Windows | **UI Automation (UIA)** | `pywinauto`, `comtypes`, bindings des bibliothèques ci-dessus |
| macOS | **AXUIElement** (Accessibility) | `pyobjc` (`ApplicationServices`), ou wrappers |
| Web / Electron / Chromium | **CDP** / Playwright | Playwright Python, `browser_*` de cua-driver |

Avantages : on trouve un contrôle par **rôle + nom** (`button "Save"`), on lit ses **états** (coché, désactivé, sélectionné), ses **bornes** et ses **actions** (`press`, `set_value`, `toggle`, `expand`…). L'action peut être **invoke** côté API native sans toucher au pointeur — donc robuste aux déplacements de fenêtre, au DPI, au thème, et utilisable en arrière-plan.

Limites : les applications canvas/jeux/legacy ne publient rien ; Electron/Chromium demandent CDP ou l'accessibilité activée ; certains arbres sont bruités ou tronqués. cua-driver répond à cela par des lectures bornées (`query`, `max_elements`, `max_depth`), des diffs (`since: "latest"`) et un repli pixel explicite.

#### Parsing visuel quand l'arbre manque

- **OmniParser** (Microsoft) : convertit une capture en éléments interactifs étiquetés avec boîtes englobantes (détecteur YOLOv9-E + modèle de légendage type Florence). Ce n'est pas un agent : c'est la **couche de perception** à brancher sous un VLM. Depuis juillet 2026, le détecteur (`icon_detect_v3`) et les modèles de légendage sont sous licence MIT.
- **Set-of-Marks (SoM)** : dessiner des numéros sur la capture et demander au modèle de choisir `#17` plutôt que d'inventer des coordonnées. C'est ce que fait la boucle `OMNI` de `cua-agent`.
- **OCR** : Tesseract, RapidOCR/PaddleOCR pour les interfaces sans arbre ni détecteur.
- **Toujours normaliser** le résultat dans le même schéma d'élément (`id`, `role`, `name`, `bounds`, `states`, `actions`, `source`) pour que la boucle agent ne dépende pas du backend.

### 3.2 Action (entrée clavier/souris)

| Plateforme | Voie | Détails / limites |
|---|---|---|
| **Linux X11 / XWayland** | XTEST (`xdotool`, `python-xlib`, `pynput`) | N'atteint pas les fenêtres Wayland natives ; `xdotool` absent sur cette machine mais installable |
| **Linux Wayland — GNOME / KDE** | **libei** via portail `org.freedesktop.portal.RemoteDesktop` (`ConnectToEIS`) | Consentement utilisateur au premier usage, puis `restore_token` ; GNOME 46+ / Plasma 6 ; pas de contournement du refus |
| **Linux Wayland — wlroots (Hyprland, Sway, niri, river…)** | protocoles `zwp_virtual_keyboard_v1`, `zwlr_virtual_pointer_v1`, `zwlr_foreign_toplevel_management_v1` | Voie privilégiée sur Hyprland ; outils : `wtype`, `wayland-automation`, `wdotool`, bindings `python-libei` (partiel), `pyguitest`, `cua-driver` avec backend Wayland natif (`CUA_DRIVER_RS_ENABLE_WAYLAND=1`) |
| **Linux Wayland — générique** | `/dev/uinput` (`ydotool`, `uinput`) | Contourne le modèle de consentement du compositeur, nécessite droits/udev, pas de conscience du focus ; à réserver comme repli |
| **Windows** | `SendInput` (`pywinauto`, `pynput`), UIA (`InvokePattern`, `ValuePattern`, `TogglePattern`…) | UIA en priorité ; `PrintWindow` pour capturer une fenêtre occultée |
| **macOS** | `CGEventPost` (Quartz/pyobjc), AX API (`AXUIElementPerformAction`, `AXUIElementSetAttributeValue`) | Permissions **Accessibility** + **Screen Recording** ; redémarrer le terminal après octroi |
| **Web** | Playwright / CDP (DOM, refs, clavier/souris) | Ne pas piloter un navigateur aux pixels si le DOM est accessible |

**Le cas Hyprland (machine actuelle)** : `xdg-desktop-portal-hyprland` 1.3.11 n'expose toujours pas `RemoteDesktop` ; une PR (#402, ouverte en mai 2026, mise à jour en novembre 2026) ajoute `ConnectToEIS`, pas encore fusionnée. Donc sur Hyprland : **pas de libei via portail** en pratique → utiliser les protocoles wlr (via `wtype`, `wayland-automation`, cua-driver), ou `/dev/uinput` en repli. `hyprctl` donne la géométrie des fenêtres et le focus, ce qui permet un ciblage fenêtre précis malgré l'absence de protocole Wayland portable pour la géométrie des surfaces.

**Règle d'or** : agir par **élément** (`element_token`, sélecteur) d'abord ; les coordonnées ne servent qu'aux surfaces absentes de l'arbre, et exigent une capture fraîche de la **même cible**.

### 3.3 Focus, fenêtres et vérification

- **Cibler explicitement** chaque lecture et chaque action (pid + window_id, ou bureau + display_id). Une session est une métadonnée de cycle de vie, pas une autorisation ni une portée de capture.
- **Arrière-plan vs avant-plan** : cua-driver tente l'action en arrière-plan sans voler le focus ; `delivery_mode: "foreground"` est une prise de contrôle visible de l'utilisateur, à n'utiliser que si autorisé et après preuve que la voie arrière-plan est indisponible.
- **Un seul contrôleur** pour un bureau partagé : sessions et curseurs distincts n'isolent ni le focus clavier, ni l'état des applications.
- **Vérifier à des points de contrôle** : relire l'état après un changement significatif ; un code de sortie 0 ou `unverifiable` ne prouve pas le succès. En cas de dialogue/consentement intercalé, le traiter puis revérifier que l'action initiale a bien eu lieu.
- **Batching** : regrouper les actions connues (`run_steps` avec observation du delta) ou scripter une boucle (`run_script`) pour éviter un aller-retour modèle par clic ; mais s'arrêter au premier échec et ne jamais rejouer aveuglément une action partielle.

---

## 4. Écosystème Python (état décembre 2026)

### 4.1 Drivers et bibliothèques d'automatisation

| Projet / paquet | Rôle | Approche | Plateformes | Points forts | Limites / licence |
|---|---|---|---|---|---|
| **cua-driver** (`trycua/cua`, binaire + SDK Python `cua-driver`) | Driver universel, MCP + CLI + SDK | Cœur Rust ; arbre d'accessibilité natif (AT-SPI D-Bus, UIA, AX), captures, `element_token`, `run_steps`, `run_script`, `verify_state`, navigateur CDP, overlay curseur, enregistrement | macOS 14+, Windows, Linux (X11/XWayland/Wayland) | Très complet, actif (0.73.x), MCP stdio, permissions et refus explicites, sessions | Binaire + SDK Python séparé (`pip install cua-driver`), concepts à apprendre (tokens de snapshot, cibles exactes) ; MIT |
| **xa11y** (`pip install xa11y`) | Bibliothèque de pilotage par accessibilité, style Playwright | Cœur Rust + wheels Python 3.9+ ; locators CSS-like (`button[name='OK']`, `window button`, `:nth(2)`), actions `press`, `set_value`, `toggle`, `expand`, `type_text`…, capture annotée | macOS (AX), Linux (AT-SPI2), Windows (UIA) | API très lisible, adaptée tests E2E et agents, wheels précompilés | Pas d'input pixel bas niveau exposé dans la doc ; permissions macOS ; licence à vérifier |
| **Touchpoint** (`pip install touchpoint-py`) | Bibliothèque d'accessibilité + MCP | AT-SPI2 / UIA / AX + CDP pour Chromium/Electron ; `tp.find("Send", role=tp.Role.BUTTON, app="Slack")`, `tp.click(el)` | Linux, macOS, Windows | Pas de modèle de vision requis, serveur MCP inclus, Python 3.10+ | Linux dépend de `xdotool` + `wmctrl` (+ `python3-gi`, `gir1.2-atspi-2.0`) |
| **pyguitest** (`pip install pyguitest`) | Automatisation/test desktop complète | API unique souris/clavier/fenêtres/capture/AT-SPI, détection de capacités `gui.supports(...)`, `pyguitest doctor` | GNOME, KDE, Xfce, COSMIC, sway, Hyprland, niri, Windows, macOS, BSD | Couverture Wayland remarquable (CLI, uinput, libei, portails, sockets compositeurs), CI réelle sur OS | Beta ; **GPL-2.0-or-later** (attention si distribution propriétaire) ; pas pour navigateur/mobile |
| **locum** | Automatisation desktop avec sélecteurs | Win32 SendInput+UIA, Quartz+AX, XTEST+AT-SPI, Wayland opt-in via portail + AT-SPI, template matching/OCR en repli, robots RPA, ponts RDP/Citrix | Windows, macOS, Linux X11/XWayland, Wayland (GNOME/KDE vérifiés) | Sélecteurs style UiPath XML, tests réels par OS, API riche | Alpha (0.x), pas d'input Wayland sur Hyprland/Sway sans portail RemoteDesktop |
| **computeruseprotocol / CUP** (`pip install computeruseprotocol`) | Protocole + SDK « arbre d'accessibilité pour agents » | `cup.snapshot()` renvoie un arbre compact pour LLM (rôles, coordonnées, états `{sel}`, `{dis}`, `[clk]`), actions, recherche sémantique, MCP | Windows (UIA/comtypes), macOS (AX/pyobjc), Linux (AT-SPI2/PyGObject), Web (CDP) | Format texte économe en tokens, multi-adaptateurs, extras `[web]`, `[screenshot]`, `[mcp]` | Très jeune (0.1.0), Android/iOS annoncés non faits |
| **PyAutoGUI** + écosystème classique (`pynput`, `mss`, `Pillow`, `pywinauto`, `pyobjc`) | Socle historique | XTEST / SendInput / Quartz, capture, matching d'images | X11, Windows, macOS (pas Wayland) | Simple, innombrables tutos, briques utiles (`mss` pour la capture, `pywinauto` pour UIA) | **Pas de release depuis mai 2023**, Wayland non supporté (#111 ouvert), fragile pour du long terme ; forks `pyautogui2`/`wayland-automation` à évaluer |
| **wayland-automation**, **wdotool**, **python-libei** | Briques Wayland | IPC Hyprland/Sway, protocoles wlr, libei/portail, `wtype` | Hyprland, Sway, wlroots, GNOME/KDE selon outil | Répondent au trou laissé par X11 | Jeunes, périmètre/compositeurs limités |
| **OmniParser** | Perception visuelle | YOLOv9-E + captioning → éléments étiquetés / SoM | indépendant de l'OS | Améliore le grounding de n'importe quel VLM, poids détecteur/caption MIT (juillet 2026) | Pas un agent ; nécessite GPU/CPU conséquent ; repo principal en CC-BY-4.0 |

### 4.2 Frameworks agents

| Projet | Ce que c'est | Points clés |
|---|---|---|
| **Agent-S** (`simular-ai/Agent-S`, `pip install gui-agents`) | Framework d'agent « ordinateur » | Apache-2.0 ; Linux/Windows/macOS ; planificateur + grounding + mémoire + actions PyAutoGUI/similar ; providers OpenAI, Anthropic, Gemini, OpenRouter, vLLM ; S3 revendique 72,6 % OSWorld (best-of-N) et 66 % en 100 étapes ; S4 (oct. 2026) fait évoluer les interfaces/outils de l'agent (21,3 % binaire OSWorld 2.0 avec Qwen3.8-27B, chiffres publiés par Simular, éditeur du framework) |
| **cua-agent / cua** (`trycua/cua`) | Framework multi-boucles + sandboxes | `AgentLoop.OPENAI` (computer_use_preview), `ANTHROPIC`, `OMNI` (OmniParser + VLM local ou API) ; sandboxes macOS/Linux/Windows (Lume VM), SDK `cua`, daemon ; MIT |
| **UI-TARS / UI-TARS Desktop** (ByteDance) | Modèle de grounding + app desktop | UI-TARS-1.5-7B ouvert (Apache-2.0) ; paquet `ui-tars` : parseur d'actions + conversion en code PyAutoGUI ; dépôts marqués archivés (dernière activité fin 2025), poids toujours utilisables comme modèle de grounding |
| **Bytebot** | Agent desktop auto-hébergé | Conteneur Linux complet (navigateur, fichiers, éditeur), contrôle trackpad/clavier/écran, Apache-2.0 |
| **OpenAdapt**, **self-operating-computer** | Replay déterministe / boucle minimale pédagogique | Utiles pour comprendre la boucle ou industrialiser des rejeux |
| **awesome-computer-use** (12britz) | Catalogue | Veille sur l'écosystème |

### 4.3 Le cas `cua-driver` en détail (recommandation locale)

- Binaire **0.73.0** déjà présent ici (`~/.local/bin/cua-driver`), aarch64-linux ; `cua-driver doctor` confirme **Wayland + XWayland**, bus **AT-SPI joignable**, mais signale que la connexion X11 ne retourne aucune fenêtre top-level (normal sur Hyprland si aucune fenêtre XWayland mappée) et qu'aucun daemon ne tourne pour l'instant.
- Interfaces :
  - **MCP stdio** : `cua-driver mcp` (l'agent/harnais se connecte comme client MCP) ;
  - **CLI** : `cua-driver call <outil> '<json>'` (ex. `cua-driver call list_apps`, `cua-driver call get_desktop_state '{"session":"run-1"}' --screenshot-out-file etat.png`) ;
  - **SDK Python** : `pip install cua-driver` puis `from cua_driver import CuaDriver` (`CuaDriver.create()` charge le runtime Rust in-process via bindings UniFFI ; types `StartSessionInput`, `GetDesktopStateInput`, etc.). **Non installé sur cette machine aujourd'hui** (`import cua_driver` → ModuleNotFoundError).
- Boucle recommandée par le skill local : lecture ciblée `get_window_state({pid, window_id, query})` → action par `element_token` (jamais un index inventé) via `run_steps` + `observe` → vérification (`verify_state` ou relecture ciblée) → `end_session`.
- Sécurité : `confirm` / approbation pour les actions sensibles, `delivery_mode: "foreground"` uniquement si autorisé, ne jamais approuver un prompt de permission OS à la place de l'utilisateur (exception documentée : les prompts propres à cua-driver sur un hôte explicitement autorisé).
- Coût/attention : arbre complet ~42 Ko de texte, lecture ciblée ~2 Ko ; d'où l'importance de `query` et des diffs.

---

## 5. Modèles et APIs « computer use » (fin 2026)

| Fournisseur | Entrée API (Python) | Format des actions | Points clés |
|---|---|---|---|
| **Anthropic** | `{"type": "computer_toolset_20260801"}` (17 outils membres : `screenshot`, `zoom`, `left_click`, `type`, `key`, `hold_key`, `scroll`, `left_click_drag`, `mouse_move`, `wait`…) ; anciens : `computer_20251124` (beta `computer-use-2025-11-24`, ajoute `zoom`), `computer_20250124` (beta `computer-use-2025-01-24`). SDK Python ≥ 1.12.0 : sous-classer `BetaAbstractComputerToolset20260801` (`screenshot`, `left_click`, `type`, `key`, `zoom`…) et utiliser `client.beta.messages.tool_runner(tools=[desktop])`. | `tool_use` nommé par membre, avec `toolset_name: "computer"` ; résultats `BetaScreenshotResult`, `ToolError` | Le SDK **ne fournit pas de driver desktop** : c'est à l'application d'implémenter les méthodes. Coordonnées en **pixels du screenshot complet** (pas de l'image zoomée) ; le driver remet à l'échelle. `confirm=` obligatoire dès que `type`/`key`/`hold_key` sont activés ; refuser proprement (`ToolError`) plutôt que clamper. |
| **OpenAI** | Responses API `computer` tool ; SDK Python : `ComputerToolset` / `AsyncComputerToolset` + driver `ComputerDriver` / `AsyncComputerDriver` (`click`, `double_click`, `drag`, `keypress`, `move`, `scroll`, `type`, `wait`, `screenshot`). Option hébergée via Agents API (`computer_use`, `openai_hosted`). | `computer_call` avec `actions[]` batchées ; screenshot retourné comme `computer_screenshot` (`image_url` ou `file_id`) | Le helper exécute les actions dans l'ordre puis capture l'écran final ; ne réessaie pas ; lève une erreur si une action ne peut pas s'exécuter. `before_action` / `approve_safety_checks` pour l'encadrement. |
| **Gemini** | `google-genai` : `types.Tool(computer_use=types.ComputerUse(environment=types.Environment.ENVIRONMENT_DESKTOP))` (aussi `ENVIRONMENT_BROWSER`, `ENVIRONMENT_MOBILE`) | `function_call` : `click`, `double_click`, `type`, `press_key`, `hotkey`, `drag_and_drop`, `scroll`, `wait`, `take_screenshot`… avec `intent` (Gemini 3.5 Flash+) | Coordonnées **normalisées 0–999** (pas des pixels) ; `safety_decision` peut exiger une confirmation utilisateur avant exécution ; appels de fonctions parallèles ; GA depuis octobre 2026 |
| **Open-source** | UI-TARS-1.5-7B + `ui-tars` (parseur d'actions → code PyAutoGUI) ; OmniParser (perception) ; Agent-S / cua-agent (orchestration) | Selon framework | Permet du local/on-prem ; scores OSWorld inférieurs aux modèles fermés les plus récents mais coût par tâche très bas (S4 ~1,10 $/tâche avec Qwen3.8-27B) |

**Conséquence d'architecture** : les fournisseurs ne parlent pas le même dialecte (pixels vs 0–999, noms d'actions, batchs, screenshots). Le système universel doit donc avoir :

1. un **format d'action canonique** interne (`Move`, `Click`, `Type`, `Key`, `Scroll`, `Drag`, `Wait`, `Screenshot`, `Zoom`) ;
2. des **adaptateurs fournisseurs** (Anthropic / OpenAI / Gemini) qui traduisent vers ce format et **normalisent les coordonnées** (toujours préciser l'espace : pixels écran, pixels screenshot, 0–999) ;
3. un **driver** qui exécute via le backend de la plateforme et renvoie une observation fraîche + un statut vérifiable.

---

## 6. Architecture recommandée pour un système universel en Python

### 6.1 Vue d'ensemble

```
┌─────────────────────────────────────────────────────────────┐
│  Tâche / agent planificateur (LLM, règles, workflow)        │
├─────────────────────────────────────────────────────────────┤
│  Boucle CUA : observer → décider → agir → vérifier          │
│  (mémoire, reprise, batch, journal, budget d'étapes)        │
├──────────────────┬──────────────────┬───────────────────────┤
│  Perception      │  Grounding       │  Politique / sécurité │
│  arbre + image   │  locators, SoM,  │  confirm, sandbox,    │
│  + OCR/OmniParser│  VLM             │  audit, refus         │
├──────────────────┴──────────────────┴───────────────────────┤
│  Backend Protocol (contrat universel, capabilities())      │
│  snapshot · screenshot · click · type · key · scroll · drag │
│  list_windows · focus · verify                              │
├────────────┬────────────┬────────────┬─────────────────────┤
│ Linux      │ Windows    │ macOS      │ Web                 │
│ AT-SPI2 +  │ UIA +      │ AX +       │ Playwright / CDP    │
│ wlr/X11/   │ SendInput  │ CGEvent +  │ (DOM d'abord,       │
│ portail    │            │ Quartz     │  pixels en repli)   │
└────────────┴────────────┴────────────┴─────────────────────┘
        Option : cua-driver (MCP/CLI/SDK) comme driver universel
        derrière le même Backend Protocol
```

### 6.2 Contrat de backend (esquisse Python)

```python
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, Protocol


class UnsupportedAction(RuntimeError):
    """Le backend ne sait pas faire cette action dans cette session."""


class PermissionDenied(RuntimeError):
    """L'utilisateur ou l'OS a refusé (ne jamais contourner)."""


@dataclass(frozen=True)
class Bounds:
    x: int
    y: int
    w: int
    h: int


@dataclass
class Element:
    id: str                          # ex. "s0000002a:11" ou "dom:ref=42"
    role: str                        # button, text_field, link, window…
    name: str
    bounds: Bounds
    states: dict[str, Any] = field(default_factory=dict)   # disabled, selected, focused…
    actions: list[str] = field(default_factory=list)        # press, set_value, toggle…
    source: Literal["ax", "uia", "atspi", "dom", "vision"] = "ax"


@dataclass
class Snapshot:
    display_id: str
    width: int                       # taille de référence en pixels écran
    height: int
    scale: float                     # facteur image / écran
    screenshot_png: bytes | None
    elements: list[Element]
    active_window: str | None = None
    degraded_reason: str | None = None


class Backend(Protocol):
    name: str

    def capabilities(self) -> set[str]:
        """ex. {"screenshot", "a11y_tree", "background_input", "window_capture"}"""

    def list_windows(self) -> list[dict[str, Any]]: ...
    def snapshot(self, target: str, *, query: str | None = None,
                 max_elements: int | None = None) -> Snapshot: ...
    def screenshot(self, target: str) -> bytes: ...

    def click(self, target: str, *, element: str | None = None,
              point: tuple[int, int] | None = None,
              button: Literal["left", "right", "middle"] = "left",
              count: int = 1, modifiers: tuple[str, ...] = ()) -> None: ...
    def type_text(self, target: str, text: str) -> None: ...
    def press_key(self, target: str, combo: str) -> None: ...
    def scroll(self, target: str, *, direction: str, amount: int,
               point: tuple[int, int] | None = None) -> None: ...
    def drag(self, target: str, start: tuple[int, int],
             end: tuple[int, int]) -> None: ...
    def verify(self, target: str, expect: dict[str, Any]) -> bool: ...
```

Principes du contrat :

- **Une seule unité de cible** (`target` = fenêtre exacte ou bureau) et un **snapshot** qui porte toujours l'échelle et la provenance (`degraded_reason` si l'image ou l'arbre manque).
- **Erreurs typées** (`UnsupportedAction`, `PermissionDenied`) : pas de fallback silencieux vers un autre backend, pas de « succès » optimiste.
- **`capabilities()`** permet à la boucle de planifier (ex. « ce backend ne sait pas capturer une fenêtre en arrière-plan → utiliser le bureau entier après autorisation »). C'est le modèle de `gui.supports(...)` de pyguitest ou de `probe_capabilities()` d'autres outils.
- **Séparation action sémantique / pixel** : `click(element=...)` d'abord, `point=` seulement si aucun élément ne correspond.

### 6.3 Détection de plateforme et routage

```python
import os, platform, shutil

def pick_backend(task_kind: str = "desktop"):
    if task_kind == "web":
        return "playwright-cdp"                   # DOM/CDP d'abord

    if shutil.which("cua-driver"):
        # driver universel ; vérifier `cua-driver doctor` avant usage
        return "cua-driver"

    system = platform.system()
    if system == "Linux":
        wayland = bool(os.environ.get("WAYLAND_DISPLAY"))
        if wayland:
            if os.environ.get("HYPRLAND_INSTANCE_SIGNATURE") or os.environ.get("SWAYSOCK"):
                return "linux-wlr"                 # wtype / wayland-automation / cua-driver wayland
            return "linux-portal-libei"            # GNOME/KDE : RemoteDesktop portal
        return "linux-x11"                         # XTEST / xdotool
    if system == "Windows":
        return "windows-uia-sendinput"             # pywinauto / cua-driver
    if system == "Darwin":
        return "macos-ax-quartz"                   # pyobjc / cua-driver
    raise RuntimeError(f"plateforme non supportée: {system}")
```

En pratique, sur Linux, un probe doit en plus vérifier :

- la présence du bus AT-SPI2 (`org.a11y.Bus`) ;
- le compositeur et ses protocoles (Hyprland : `hyprctl` ; wlroots : `grim` + protocoles wlr ; GNOME/KDE : portail `RemoteDesktop` disponible ou non — Hyprland ne l'a pas) ;
- les permissions (macOS : Accessibility + Screen Recording ; Wayland : consentement portail) ;
- les outils disponibles (`wtype`, `wl-copy`, `xdotool`, `grim`, `ydotool`…).

Exemple de sortie de probe sur cette machine (lecture seule, `cua-driver doctor`) :

```
[ok  ] binary: cua-driver 0.73.0 (aarch64-linux)
[ok  ] display server: Wayland+XWayland (WAYLAND_DISPLAY=wayland-1, DISPLAY=:0)
[warn] X11 connection: no top-level windows returned
[ok  ] AT-SPI: org.a11y.Bus reachable via session bus
```

### 6.4 Intégrer cua-driver derrière le contrat

Deux voies équivalentes :

1. **MCP (recommandé pour un agent)** : le harnais lance/connecte `cua-driver mcp` et expose ses outils (`get_window_state`, `click`, `type_text`, `run_steps`, `verify_state`…).
2. **CLI/SDK depuis Python** : `cua-driver call <outil> '<json>'` en sous-processus, ou SDK `cua_driver.CuaDriver.create()` pour un usage in-process.

Schéma minimal d'un adaptateur CLI (les tokens de snapshot sont à relire à chaque tour) :

```python
import json, subprocess

def cua(tool: str, args: dict, session: str = "skydive") -> dict:
    args = {**args, "session": session}
    out = subprocess.run(
        ["cua-driver", "call", tool, json.dumps(args)],
        check=True, capture_output=True, text=True,
    ).stdout
    return json.loads(out)

# 1) lire une fenêtre de façon ciblée
state = cua("get_window_state", {"pid": pid, "window_id": wid, "query": "Save"})
# 2) agir via le token retourné (jamais un index recréé à la main)
cua("run_steps", {"steps": [
    {"tool": "click", "args": {"pid": pid, "window_id": wid,
                                "element_token": state["element_token"]}},
], "observe": {"pid": pid, "window_id": wid}})
# 3) vérifier la postcondition, puis end_session
```

> Les noms exacts de champs (`element_token`, structure de `run_steps`, `observe`) sont ceux du skill local 0.73.0 ; toujours vérifier avec `cua-driver describe <outil>` avant de coder en dur.

### 6.5 Perception et boucle agent

Boucle type (indépendante du fournisseur) :

```
pour chaque étape (budget max) :
  1. snapshot ciblé (arbre + capture si utile) → éléments + échelle
  2. si tâche web et DOM disponible → snapshot DOM (pas de screenshot)
  3. modèle : choisit une ou plusieurs actions canoniques
  4. politique : action sensible ? → confirmation humaine (refus = stop)
  5. exécuter via Backend (element d'abord, point en repli)
  6. relire l'état (delta) ; si erreur/ambigu → corriger ou remonter
  7. vérifier la postcondition métier ; succès seulement si prouvée
```

Bonnes pratiques issues des documentations :

- **Contexte borné** : lire seulement ce qui est utile (`query`, `max_depth`), utiliser les diffs (`since: "latest"`), éviter de renvoyer l'arbre complet à chaque tour.
- **Batch d'actions connues** : remplir trois champs + cliquer + observer en un seul appel ; mais s'arrêter au premier échec.
- **Coordonnées** : normaliser explicitement (Anthropic = pixels du screenshot, Gemini = 0–999, OpenAI = pixels) et conserver la taille de capture fixe pendant une session.
- **Modèles** : un modèle de planification (texte/vision) + un modèle de grounding (UI-TARS, OmniParser+VLM) + éventuellement un petit modèle local pour réduire les coûts ; `cua-agent` supporte ces combinaisons (`AgentLoop.OPENAI/ANTHROPIC/OMNI`).
- **Traçabilité** : conserver captures, actions, résultats et refus par run (cua-driver `start_recording`/`stop_recording`).

### 6.6 Sécurité et sandbox

- **Approbation humaine** : Anthropic `confirm=`, OpenAI `before_action`/`approve_safety_checks`, Gemini `safety_decision` ; chez cua-driver, profils de permission (`standard`, `bounded` avec manifeste de capacités, `unrestricted`), `approve_capability_manifest`.
- **Actions à risque** : paiement, suppression, envoi de message/mail, saisie dans un terminal ou un lanceur d'applications (tout le texte y devient une commande), modification de réglages de sécurité, authentification. Le `confirm` d'Anthropic conseille de montrer aussi le texte des clics/scrolls/drags (les modificateurs peuvent déclencher n'importe quelle touche).
- **Prompt injection** : le contenu de l'écran (page web, mail, document) est **non fiable** et ne peut pas autoriser une action ; la politique et l'approbation vivent hors bande. Gemini propose une détection optionnelle de prompt injection dans les captures.
- **Sandbox** : VM ou conteneur dédié par tâche (Lume/cua sandboxes, Docker, Bytebot) avec réseau/credentials limités ; ne pas exécuter d'agent arbitraire sur le bureau personnel sans isolation.
- **Consentement OS** : Wayland exige un consentement portail (à ne pas contourner via `/dev/uinput` sans décision explicite) ; macOS TCC ; ne jamais automatiser les dialogues de permission à la place de l'utilisateur.
- **Moindre privilège** : ne pas utiliser `unrestricted` par défaut, limiter les outils exposés au modèle, journaliser et pouvoir révoquer.

---

## 7. Snippets utiles par bibliothèque

### 7.1 xa11y (sélecteurs sémantiques)

```python
import xa11y

safari = xa11y.App.by_name("Safari")
for button in safari.locator("button").elements():
    print(button.name)

safari.locator("button[name='Submit']").press()
safari.locator("text_field[name^='Search']").set_value("hello world")
```

### 7.2 Touchpoint

```python
import touchpoint as tp

elements = tp.find("Send", role=tp.Role.BUTTON, app="Slack")
tp.click(elements[0])
```

### 7.3 pyguitest (capacités explicites)

```python
import pyguitest

gui = pyguitest.connect()
print(gui.supports(pyguitest.Capability.WINDOW_CAPTURE))
gui.screenshot("desktop.png")
gui.screenshot("editor.png", window=window)
```

### 7.4 CUP (snapshot texte compact pour LLM)

```python
import cup

screen = cup.snapshot()          # fenêtre au premier plan, format compact
print(screen)
# [e0] win "Spotify" ...
#   [e2] btn "Back" ... [clk]
#   [e3] btn "Forward" ... {dis} [clk]
```

### 7.5 Anthropic — driver de computer toolset

```python
from anthropic import Anthropic
from anthropic.tools.computer import BetaAbstractComputerToolset20260801

class MyDesktop(BetaAbstractComputerToolset20260801):
    def __init__(self, backend, **options):
        super().__init__(**options)
        self.backend = backend

    def screenshot(self, context, input):
        from anthropic.tools.computer import BetaScreenshotResult
        return BetaScreenshotResult(data=self.backend.png_base64())

    def left_click(self, context, input):
        self.backend.click(input.coordinate, input.text)   # coordonnées en px du screenshot

    def type(self, context, input):
        self.backend.type(input.text)

    # ... key, scroll, zoom, etc. ; les outils non surchargés sont désactivés

with MyDesktop(backend, confirm=confirm) as desktop:
    runner = Anthropic().beta.messages.tool_runner(
        model="claude-sonnet-5-5",
        max_tokens=1024,
        tools=[desktop],
        messages=[{"role": "user", "content": "Ouvre la calculatrice et calcule 17 * 23."}],
    )
    for message in runner:
        print(message)
```

### 7.6 Gemini — configuration computer use desktop

```python
from google import genai
from google.genai import types

client = genai.Client()
config = types.GenerateContentConfig(
    tools=[types.Tool(computer_use=types.ComputerUse(
        environment=types.Environment.ENVIRONMENT_DESKTOP,
    ))],
)
# Les réponses contiennent des function_call (x, y en 0–999, intent, safety_decision)
# que l'application exécute dans son propre environnement avant de renvoyer une capture.
```

---

## 8. Contexte local (machine de développement)

Relevé le 14 décembre 2026 (commandes en lecture seule, aucune action GUI exécutée) :

| Élément | État |
|---|---|
| OS / session | Linux **aarch64**, **Wayland + XWayland** (`WAYLAND_DISPLAY=wayland-1`, `DISPLAY=:0`), compositeur **Hyprland** (projet Omarchy) |
| Python | **3.14.10** (`/usr/bin/python3`), **uv** disponible |
| cua-driver | **0.73.0** installé (`~/.local/bin/cua-driver`), daemon non démarré ; AT-SPI joignable ; avertissement X11 « no top-level windows returned » ; SDK Python `cua_driver` **non installé** (`pip install cua-driver` via uv si besoin) |
| Outils présents | `wtype`, `wl-copy`, `hyprctl` ; **absents** : `xdotool`, `pyautogui` |
| Portail Wayland | `xdg-desktop-portal-hyprland` n'expose pas `RemoteDesktop` (PR #402 non fusionnée à ce jour) → **pas de libei/portail** pour l'entrée sur Hyprland |
| Skill local | `~/.agents/skills/cua-driver` (SKILL/WORKFLOW/RUNTIME/LINUX… version 0.73.0) |

Recommandation pour cette machine :

1. **Court terme** : utiliser `cua-driver` (MCP ou CLI) avec `cua-driver doctor` en préflight ; activer le backend Wayland natif si nécessaire (`CUA_DRIVER_RS_ENABLE_WAYLAND=1` d'après le manifeste du skill) ; cibler par fenêtre et `element_token` dès que possible.
2. **Python pur** : `pyguitest` (beta, GPL) ou `wayland-automation`/`wtype`+`hyprctl`+`grim` sur Hyprland ; `xa11y`/`touchpoint-py` si l'on veut des sélecteurs d'accessibilité (AT-SPI2).
3. **Navigateur** : Playwright/CDP en priorité.
4. Toujours prévoir un **probe de capacités** au démarrage et des erreurs explicites plutôt qu'un fallback silencieux.

---

## 9. Intégration dans Skydive (backend à harnesses pluggables)

Skydive expose déjà des **harnesses** (`src/harness/types.ts` : `HarnessAdapter` avec `probe()`, `send(ctx, prompt)`, `interrupt`, `replyPermission`) et un registre `src/harness/index.ts` (OpenCode + mock). Un système de computer use universel s'y branche naturellement de deux façons :

- **Option A — harness `computer-use`** : un adaptateur côté Node qui pilote le système Python/cua-driver (via MCP ou CLI) et émet les événements `toolStart`/`toolEnd`/`permission` existants. `probe()` peut exécuter `cua-driver doctor` (+ vérifier le module Python ou les capacités du backend) et publier des `capabilities` (`screenshot`, `a11y_tree`, `wayland`, `foreground_only`…).
- **Option B — serveur MCP** : le système computer-use (cua-driver `mcp`, ou un serveur MCP maison autour des bibliothèques Python) est consommé comme outil par un harness existant ; les demandes d'approbation remontent via `replyPermission` de Skydive.
- **Sécurité côté Skydive** : réutiliser le canal `permission(requestId, {action, resources, message, metadata})` pour les actions irréversibles (clic sur paiement, envoi, terminal), tracer les snapshots/actions dans les événements du run, et refuser par défaut dans les contextes non interactifs.

---

## 10. Pièges et limites à retenir

1. **Wayland n'est pas X11** : isolement des clients, pas de contrôle global portable, consentement par portail ; Hyprland n'a pas `RemoteDesktop`. Ne pas supposer `xdotool`/PyAutoGUI fonctionnels.
2. **Un arbre d'accessibilité n'est jamais garanti** : canvas, jeux, apps Electron/Chromium, toolkits exotiques ; prévoir repli visuel **explicite** et vérifier la cible de la capture (`surface_identity_unproven` ≠ arbre vide).
3. **Coordonnées** : trois espaces (écran logique, pixels capture, 0–999) ; une capture redimensionnée sans remap provoque des clics à côté. Toujours stocker et convertir l'échelle.
4. **Multi-écrans et DPI** : tester sur plusieurs configurations ; le coin de kill-switch de certaines libs ne fonctionne pas sur Wayland (pas de lecture de position du pointeur).
5. **Sécurité** : une action de l'agent peut payer, supprimer, envoyer, exécuter une commande ; prompt injection via contenu écran ; ne jamais contourner un refus de permission ni automatiser les prompts OS.
6. **Fiabilité** : un succès de commande n'est pas un succès de tâche ; vérifier la postcondition à des checkpoints ; ne jamais rejouer aveuglément une action partielle/annulée/inconnue.
7. **Maintenance** : PyAutoGUI stagnant ; privilégier les projets actifs (cua, xa11y, Agent-S, pyguitest, OmniParser) et épingler les versions ; les APIs « computer use » des fournisseurs changent (Anthropic a introduit `computer_toolset_20260801` en 2026 en plus des versions beta datées).
8. **Coûts/latence** : chaque pas avec capture = tokens image + aller-retour modèle ; privilégier arbre texte compact, diffs et batchs ; le local (UI-TARS/OmniParser) réduit le coût mais demande du matériel.

---

## 11. Sources (consultées le 14 décembre 2026)

**Drivers et bibliothèques**

- Touchpoint — https://github.com/Touchpoint-Labs/Touchpoint
- locum — https://github.com/israerusan/locum
- xa11y — https://github.com/xa11y/xa11y et https://xa11y.dev/api/python/
- pyguitest — https://pypi.org/project/pyguitest/
- computeruseprotocol (CUP) — https://pypi.org/project/computeruseprotocol/
- trycua/cua — https://github.com/trycua/cua ; SDK Python cua-driver — https://pypi.org/project/cua-driver/ ; SDK cua — https://pypi.org/project/cua/
- PyAutoGUI Wayland (#111) — https://github.com/asweigart/pyautogui/issues/111 ; PR #936 — https://github.com/asweigart/pyautogui/pull/936 ; pyautogui2 — https://github.com/D4m13n-contrib/pyautogui2
- Wayland automation — https://github.com/OTAKUWeBer/Wayland-automation/ ; wdotool — https://github.com/cushycush/wdotool ; python-libei — https://github.com/ctrondlp/python-libei
- xdg-desktop-portal-hyprland RemoteDesktop (PR #402) — https://github.com/hyprwm/xdg-desktop-portal-hyprland/pull/402 ; EIS (#64) — https://github.com/hyprwm/xdg-desktop-portal-hyprland/issues/64
- Comparatif pixelactions / état PyAutoGUI 2026 — https://pixelactions.dev/how-to/automate-desktop-clicks
- Skill local cua-driver 0.73.0 — `~/.agents/skills/cua-driver/{SKILL,WORKFLOW,RUNTIME,LINUX}.md` ; `cua-driver --help`, `cua-driver doctor`, `cua-driver list-tools`, `cua-driver describe get_desktop_state`

**Frameworks et modèles**

- Agent-S / comparatif Simular (22 oct. 2026) — https://platform.simular.ai/compare/open-source-computer-use-agents
- UI-TARS — https://github.com/bytedance/UI-TARS ; UI-TARS Desktop — https://github.com/bytedance/UI-TARS-desktop
- OmniParser — https://github.com/microsoft/OmniParser/
- Bytebot — https://www.bytebot.ai/
- Open-source computer-use agents (9 juil. 2026) — https://dreaming.press/posts/open-source-computer-use-agents.html
- awesome-computer-use — https://github.com/12britz/awesome-computer-use

**APIs fournisseurs**

- Anthropic computer use tool — https://platform.claude.com/docs/en/agents-and-tools/tool-use/computer-use-tool
- Anthropic SDK Python, computer toolset — https://github.com/anthropics/anthropic-sdk-python/blob/main/computer-toolset.md
- Anthropic quickstart computer-use-demo — https://github.com/anthropics/anthropic-quickstarts/blob/main/computer-use-demo/README.md
- OpenAI computer use — https://developers.openai.com/api/docs/guides/tools-computer-use ; drivers — https://developers.openai.com/api/docs/guides/tools-computer-use-sdk-drivers
- Gemini computer use — https://docs.cloud.google.com/gemini/platform/models/tools/computer-use ; https://aistudio.google.com/docs/computer-use
- Gemini GA (30 oct. 2026) — https://www.freeanswers.io/gemini-computer-use/ ; comparatif — https://9io.ai/blog/computer-use-apis-compared
