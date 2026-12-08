# An inline image can stay in ZCode's storage after an interrupted prompt

An inline image reaches ZCode before its prompt does. The plugin uploads the image in chunks and
commits it, and the prompt then refers to the committed copy. An upload that fails or is stopped
before the commit is aborted, and sending the prompt again uploads the image from the start.

ZCode keeps a committed image in the storage of the session even when the ZCode process is killed
before the message is sent.

Revisit when ZCode discards a committed attachment that no message referred to.
