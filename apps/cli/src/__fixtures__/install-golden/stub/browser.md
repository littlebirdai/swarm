
## Browser

Use your Chrome through the Cast extension. Adds `swarm browser` for opening pages, reading, clicking, typing, screenshots, and debugging in your own Chrome through the Cast extension. Agents use their own background tabs, created only for an explicit URL; checks never create blank tabs. `open` reuses this session's tab and an abandoned Cast tab already on that URL. When you are done, always close this tab and any others you opened, unless the human still needs them. `swarm browser tab close <id>` for extras, then `swarm browser stop`. Leave the human's and other sessions' tabs alone. All ordinary commands, including `start`, use your Chrome; a missing or disconnected extension never launches a separate browser. If it is not installed or not paired, a setup card in the conversation walks you through installing it from https://chromewebstore.google.com/detail/codecast/odfpgkdaibmjhhnbndgbjlhdbciciifd and pairing it; https://swarm.littlebird.ai/setup/browser does the same. The separate agent Chrome is a last resort requiring your explicit permission, never a shortcut for verification, unattended work, or sign-in trouble. Old browser overrides and another agent's brief do not authorize a separate browser; ordinary commands always use your Chrome.

Run `swarm guide browser` for the commands and flags. The guide ships inside the binary you run, so it always matches the `swarm` that will execute them.
<!-- cast @VERSION@ -->
<!-- /swarm-browser -->
