# Paseo system prompts are not applied

Paseo passes user, daemon, and plugin system instructions in
`ProviderSessionConfig.systemPrompt`. ZCode V4 has no system prompt field in
`createSession.config` or a session command for setting it. The plugin cannot
apply these instructions as a system message.

With ZCode CLI 0.18.3, adding a test string as `createSession.config.systemPrompt`
allowed the session to open, but the string was absent from the model request.

Revisit when `createSession.config` or a session command gains a system prompt
setting.
