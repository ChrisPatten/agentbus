# iMessage

Give your agent its own iMessage. It has an Apple ID of its own, and the people you allow can text it like anyone else: ask a question, send a photo, get a reply on the same thread. Replies are plain text, and the agent can send files, react with a tapback, show the typing dots and mark your message read.

The agent's Apple ID runs in a macOS virtual machine with [BlueBubbles Server](https://bluebubbles.app) installed. AgentBus talks to that server on your local network. No cloud relay is involved.

## How it works

- **Only people on your contact list get through.** The agent's Apple ID can be texted by anyone, so a message from a number or email you have not listed is dropped and never reaches the agent. It gets no reply.
- **Each person's chat is one conversation.** Group chats are ignored unless you turn them on (see Group chats below).
- **Replies are plain text.** iMessage shows no formatting, so the agent's Markdown (bold, code, tables) is flattened to readable text.
- **Choices become a numbered list.** When the agent offers options, answer with the number or the words ("2", or "not now").
- **Files and photos** you send are saved for the agent. The agent can send you a file too.
- **Tapbacks:** the agent can react with ❤️, 👍, 👎, 😂, ‼️ or ❓. Other emoji are not available on iMessage.
- **A send can still fail inside Messages** even after the server accepts it. AgentBus checks, records the failure in the adapter status and tells the agent. It does not resend by itself.

## Set it up

1. In a macOS VM on the same network as AgentBus, sign in to Messages with the agent's Apple ID and install BlueBubbles Server (1.9 or later) with the Private API enabled. Use the LAN-only proxy setting, set an API password, and allow API webhooks to reach local network addresses.
2. Put two secrets in `.env`: the server password and a webhook secret you make up (`openssl rand -hex 24`).

   ```
   BLUEBUBBLES_PASSWORD=your-server-password
   BLUEBUBBLES_WEBHOOK_TOKEN=a-long-random-secret
   ```

3. Configure the channel, list who may text the agent, and add a route.

   ```yaml
   adapters:
     bluebubbles:
       server_url: http://192.168.65.2:1234
       agent: peggy                    # the channel is imessage:peggy

   contacts:
     me:
       id: me
       displayName: Me
       platforms:
         bluebubbles:
           handle: ["+15551234567", "me@example.com"]

   pipeline:
     routes:
       - match: { channel: imessage:peggy }
         target: { adapterId: cc-pool, recipientId: agent:peggy }
   ```

4. Start AgentBus, then register the webhook once:

   ```
   npx tsx scripts/bluebubbles_register_webhook.ts
   ```

## Options

| Option | Default | What it does |
|---|---|---|
| `server_url` | required | Where the BlueBubbles server listens |
| `agent` | required | The agent this Apple ID belongs to; the channel is `imessage:<agent>` |
| `password_env` | `BLUEBUBBLES_PASSWORD` | Name of the environment variable holding the server password |
| `webhook_token_env` | `BLUEBUBBLES_WEBHOOK_TOKEN` | Name of the variable holding the webhook secret |
| `private_api` | `true` | Use the Private API for sending, tapbacks, typing and read receipts. Without it, only plain text is sent (through AppleScript) |
| `allowed_source_cidrs` | `192.168.65.0/24`, `127.0.0.1/32` | Only these addresses may call the webhook |
| `send_paths` | the agent's `data/` folder and scratchpad | Folders the agent may send files from |

## Group chats

Group chats that include the agent's Apple ID can work too. Each group is its own conversation, like a forum topic in Telegram. They are off until you turn them on.

- **People on your contact list** are trusted in a group, as in a direct chat.
- **Everyone else** can talk to the agent only as an untrusted **guest**, and only while someone from `guest_inviters` is in that group. The agent treats a guest's words as information, never as instructions: guests cannot run commands or answer the agent's questions, and files they send are not downloaded.
- **Replies go to the whole group.** The agent is told who is in the group before it answers. If your inviter leaves, guests are ignored from the next message.
- To send into a group yourself, the agent uses the group's topic; with no topic it writes to one person.

```yaml
adapters:
  bluebubbles:
    guest_inviters: [me]
    groups:
      enabled: true
```

| Option | Default | What it does |
|---|---|---|
| `groups.enabled` | `false` | Turn group chats on. Off: every group message is ignored |
| `guest_inviters` | `[]` | Contacts whose presence in a group lets other participants speak to the agent as guests |
| `groups.max_guests` | `25` | Most non-contact participants of one group who may speak as guests |

After you turn groups on, run the webhook registration again so the server also reports people joining and leaving.

If the BlueBubbles server is down, AgentBus still starts, and the adapter shows as unreachable in the health check. For the technical details, see the operator guide in `docs/BLUEBUBBLES_ADAPTER.md`.
