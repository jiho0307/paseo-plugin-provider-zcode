# Account models need a prompt in ZCode Desktop first

ZCode Desktop creates the key `zcode-api-key` in a project of an account when it first asks ZCode
for a token for that account, which a prompt sent in ZCode Desktop does. The plugin asks for the
same token in the place of Desktop and creates nothing in the account. An account that signed in
to ZCode Desktop and sent no prompt there has no key, so a turn in Paseo that uses an account
model ends with `No zcode-api-key found`.

Send one prompt in ZCode Desktop. The key stays with the account, so this is needed once.

Revisit when ZCode Desktop stops creating `zcode-api-key`, so that a prompt there no longer provides
one.

[Record 19](../decisions/0019-stand-in-for-zcode-desktop-in-the-token-exchange-and-create-no-api-key.md)
has the reason the plugin creates no key.
