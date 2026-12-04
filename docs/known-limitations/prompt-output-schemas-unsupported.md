# Structured output schemas are unsupported

Paseo passes a requested JSON Schema in `prompt.outputSchema`. ZCode V4's
`sendText` command has no field for an output schema, so the plugin cannot
constrain generation to that schema. The plugin does not advertise
`prompt.output_schema`, and Paseo rejects requests that require it, including
`paseo run --output-schema`.

A possible workaround is to include the schema in the prompt and validate the
response after generation. Paseo CLI already validates structured responses and
retries invalid ones up to twice, but it still requires the capability for the
initial request. Direct SDK calls would need their own response validation.
Retries can add latency and model usage, and the response can still fail
validation. This workaround has not been implemented.

Revisit when ZCode V4's `sendText` accepts an output schema for a turn.
