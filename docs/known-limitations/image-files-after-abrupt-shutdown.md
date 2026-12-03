# Temporary image files can remain after an abrupt shutdown

Status: inferred from the plugin's image staging and cleanup code.

The plugin writes inline prompt images to `paseo-zcode-attachments` under the
daemon host's OS temporary directory. It removes these copies when the
corresponding turn ends, the prompt fails, or the connection closes. If the
plugin process is forcibly stopped before it can run cleanup, the copies can
remain on disk. The plugin does not remove files left by previous runs at
startup.
