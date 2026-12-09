# An image of an imported session does not appear in the timeline

Status: no longer reproduced for a prompt sent from Paseo on 2026-12-10 (ZCode CLI 0.18.4, Paseo
0.20.3). It was reproduced on 2026-12-08 (ZCode CLI 0.18.3, Paseo 0.20.1).

An image attached to a prompt reaches ZCode, and the model answers from what it shows. Paseo shows
the image on the message it submitted: its daemon keeps the image with the submitted prompt and
finds it again by the client message ID that the plugin sends with the replayed message. The image
is still there after a reload and after the agent is reopened from the archive.

History that Paseo did not submit, such as an imported session, shows the text of a message alone.
In the plugin SDK the item of a user message carries a text, a message ID and a client message ID,
and nothing else, so the plugin has nowhere to name the image.

Name an image in the text of its prompt, so that an imported session says which one a message
carried.

Revisit when the plugin SDK lets the item of a user message name its attachments.
