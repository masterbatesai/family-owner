# Family Library Owner

A [Millennium](https://steambrew.app) plugin for the Steam client that shows **which Steam Family member owns a game** you're borrowing.

Steam's library page for a shared game only says *"From your Steam Family library"*. This plugin adds the owner next to it, using Steam's own avatar-and-name component:

![Library page showing "From your Steam Family library · Owned by" with the owner's avatar and name](screenshot.png)

- If several family members own the game, all of them are listed. The owner of your preferred copy comes first, marked with Steam's yellow star (the same one as in *Change Preferred Copy*).
- Click an owner to open their Steam profile.
- Games you own yourself are left unchanged.

## How it works

The plugin is frontend-only (the Lua backend just reports ready). On a library game page it:

1. Asks Steam for the game's lenders with `SteamClient.FamilySharing.GetAvailableLenders(appid)`, the same data Steam's own library hover uses. It falls back to the app overview's `owner_account_id`.
2. Leaves out your own account.
3. Renders each owner into the "From your Steam Family library" row with Steam's persona component, so names follow your friend nicknames and show online status.

It makes no network requests of its own and stores nothing.

## Building

```sh
npm install
npm run build      # writes .millennium/Dist/index.js
```

To install manually, put this folder in `Steam/millennium/plugins/family-owner`, build it, enable **Family Library Owner** in Millennium's plugin list, and restart Steam.

## AI disclosure

Most of this plugin's code was written with generative AI (Anthropic's Claude), then tested in the Steam client by the maintainer.

## License

MIT, see [LICENSE](LICENSE).
