# Open-Skydive Black — agent cursor theme

A black variant of Cua Driver's built-in `cua.default` cursor, used by the Open-Skydive computer-use driver so the synthetic agent pointer is **black with a white outline** on any background (the default cursor is tinted with the session color).

| File | Purpose |
|---|---|
| `open-skydive-black.cua-theme` | Compiled theme installed into `~/.local/share/cua-driver/cursor-themes/`. |
| `open-skydive-black.lottie` | dotLottie source (12 actions, profile `cua-driver-actions-v2`). |

- Theme id: `com.open-skydive.cursor.black`
- Derived from [`cua.default.lottie`](https://github.com/trycua/cua/blob/main/libs/cua-driver/rust/crates/cursor-overlay/assets/cua.default.lottie) (Cua Driver, MIT license): the blue pointer/glow fills were changed to black, the soft glow layers were removed to keep the arrow crisp, and the theme id/name were changed. The arrow shape, hotspot and white outline are unchanged.
- `src/computer.ts` installs this theme on first use if it is missing, turns the host halo off (`cursor.halo off`) so no colored glow surrounds the black pointer, and re-selects the theme before cua-driver actions because cua-driver scopes the selection to a session that expires after 5 minutes of inactivity.

Rebuild after editing the source:

```bash
cua-driver cursor-theme validate assets/cursor-themes/open-skydive-black.lottie
cua-driver cursor-theme build assets/cursor-themes/open-skydive-black.lottie \
  --output assets/cursor-themes/open-skydive-black.cua-theme
cua-driver cursor-theme install assets/cursor-themes/open-skydive-black.cua-theme
```

License: MIT (same as Cua's default cursor artwork).
