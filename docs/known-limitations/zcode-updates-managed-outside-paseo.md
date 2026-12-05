# ZCode updates are managed outside Paseo

Paseo cannot check for or install ZCode updates through this plugin. Use the
update mechanism for your ZCode installation. On Arch Linux, update
`zcode-bin` using the package workflow you used to install it.

The tested ZCode CLI (0.18.3) has no standalone update command. The plugin
does not advertise `installation.checkForUpdates` or `installation.update`.

Revisit when the update mechanisms for supported ZCode installation methods
have been verified.
