# An imported session starts with the settings of the composer

A session imported from ZCode starts with the model, thinking level and mode that the Paseo
composer shows, which are the catalog defaults where nothing else was chosen. The settings the
session was used with in ZCode are not read, and its first message runs with those of the
composer. Choose them in the composer before the first message to continue as before.

Paseo opens an imported session and a resumed one with the same `session.open` input, so the
plugin cannot tell them apart and applies the settings Paseo sent with the session.

Revisit when the `session.open` input tells an imported session from a resumed one.
