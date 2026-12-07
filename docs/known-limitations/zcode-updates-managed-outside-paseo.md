# ZCode updates are managed outside Paseo

Paseo cannot check for or install ZCode updates through this plugin. Use the
update mechanism for your ZCode installation. On Linux, use the package manager
you installed it with, such as the AUR `zcode-bin` package or the official
.deb, .rpm, and pacman packages. On macOS and Windows, update ZCode Desktop as
you would any other desktop app. An update keeps the install directory, so the
plugin needs no reload afterwards.

On Windows the plugin process loads the keyring binding from the install
directory, and Windows does not let a loaded library be replaced. If the ZCode
update reports a file in use, run `paseo plugin disable paseo-plugin-provider-zcode`,
update ZCode, and then run `paseo plugin enable paseo-plugin-provider-zcode`.
This has not been tried with a real update.

The tested ZCode CLI (0.18.3) has no standalone update command. The plugin
does not advertise `installation.checkForUpdates` or `installation.update`.

Revisit when the update mechanisms for supported ZCode installation methods
have been verified.
