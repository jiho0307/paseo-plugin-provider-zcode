# Paseo system prompts are not applied

Paseo passes user, daemon, and plugin system instructions in
`ProviderSessionConfig.systemPrompt`. ZCode has no system prompt field in the
V3 `session/create` the plugin creates sessions with, in V4
`createSession.config`, or in a session command. The plugin cannot apply these
instructions as a system message.

With ZCode CLI 0.18.3, adding a test string as `createSession.config.systemPrompt`
allowed the session to open, but the string was absent from the model request.

Revisit when session creation or a session command gains a system prompt
setting.
