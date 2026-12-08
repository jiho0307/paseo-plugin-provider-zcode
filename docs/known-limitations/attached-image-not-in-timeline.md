# An attached image does not appear in the timeline

Status: reproduced on 2026-12-08 (ZCode CLI 0.18.3, Paseo 0.20.1).

An image attached to a prompt reaches ZCode, and the model answers from what it shows. The
timeline of the agent shows the text of the message alone. In the plugin SDK the item of a user
message carries a text, a message ID and a client message ID, and nothing else, so the plugin has
nowhere to name the image.

Name an image in the text of its prompt, so that the timeline says which one a message carried.

Revisit when the plugin SDK lets the item of a user message name its attachments.
