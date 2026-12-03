# Prepare a reply in Mail

Use `action_prepare` when you have enough information to propose a reply or forward for the owner. Use the actual mailbox, conversation and message IDs from Mail. At the `reference` handover level, use the source the owner gave you for reading Gmail. Preparing a reply in Diligent itself makes no Google request.

- Choose `reply`, `reply_all` or `forward`. Give only the new words in `words`, up to 10,000 characters. Leave the original, the subject and reply recipients to the editor. For a forward only, you can include `to` as comma-separated bare addresses. Include an address only when you know who the owner wants to receive it.
- Use the same `request_id` and input if your answer was lost. `prepared` returns a proposal ID. `already_prepared` means the conversation already has one waiting. Leave that proposal for the owner.
- `action_list` lists waiting IDs at Read. `action_get` shows the prepared words at Prepare. A proposal expires after 30 days. Only the owner edits, discards or saves it from the conversation, and only the owner can send the saved Gmail draft.

See the [prepared replies contract](../modules/effects/CONTEXT.md#mail-slice-3-prepared-replies).
