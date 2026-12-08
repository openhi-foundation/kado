import { conversationOf } from "../assistant/assistant";
import type { Coordinator } from "../coordinator";
import type { SlackApi, SlackInstallStore } from "./api";
import type { SlackThread } from "./replies";

/**
 * The Kado team's channel, in the admin organization's Slack (OpenHI runs
 * Kado cloud). Help and access requests from any workspace land there,
 * and a reply in the post's thread goes back to whoever asked.
 */
export class SlackAdmin {
  public constructor(
    private readonly coordinator: Coordinator,
    private readonly installs: SlackInstallStore,
    private readonly api: SlackApi,
    private readonly log: (line: Record<string, unknown>) => void = (line) =>
      console.log(JSON.stringify(line)),
  ) {}

  /**
   * Tell the Kado team. `from` is the thread it's about, so their reply
   * reaches it. Returns whether there's an admin channel to tell.
   */
  public async notify(text: string, from?: SlackThread): Promise<boolean> {
    const admin = await this.coordinator.getSlackAdmin();
    const install = admin ? await this.installs.get(admin.team) : undefined;
    if (!admin || !install) {
      this.log({ msg: "kado.admin_unset", length: text.length });
      return false;
    }
    const link = from ? await this.permalink(from) : undefined;
    const posted = await this.api.call<{ ts: string }>(
      "chat.postMessage",
      install.botToken,
      {
        channel: admin.channel,
        text: [
          text,
          ...(link ? [`<${link}|The thread>`] : []),
          ...(from ? ["_Reply in this thread to answer them._"] : []),
        ].join("\n"),
      },
    );
    if (from) {
      await this.coordinator.putRelay(posted.ts, from);
      // A person is on it now: Kado stops answering in that thread.
      await this.coordinator.putHandoff(conversationOf(from), {
        team: admin.team,
        channel: admin.channel,
        ts: posted.ts,
      });
    }
    return true;
  }

  /**
   * Something said in a thread handed to the Kado team: post it in the
   * team's thread so they see it. Returns whether the thread was handed off.
   */
  public async forward(
    from: SlackThread,
    who: () => Promise<string>,
    text: string,
  ): Promise<boolean> {
    const handoff = await this.coordinator.getHandoff(conversationOf(from));
    if (!handoff) return false;
    const install = await this.installs.get(handoff.team);
    if (!install) return true;
    await this.api.call("chat.postMessage", install.botToken, {
      channel: handoff.channel,
      thread_ts: handoff.ts,
      text: `*${await who()}:* ${text}`,
    });
    return true;
  }

  /**
   * A reply in an admin post's thread: pass it to the thread the post is
   * about. Returns whether it was one.
   */
  public async relay(
    team: string,
    channel: string,
    threadTs: string,
    text: string,
  ): Promise<boolean> {
    const admin = await this.coordinator.getSlackAdmin();
    if (!admin || admin.team !== team || admin.channel !== channel) {
      return false;
    }
    const to = await this.coordinator.getRelay(threadTs);
    if (!to) return false;
    const install = await this.installs.get(to.team);
    if (!install) return true;
    await this.api.call("chat.postMessage", install.botToken, {
      channel: to.channel,
      thread_ts: to.threadTs,
      text: `From the Kado team: ${text}`,
    });
    return true;
  }

  private async permalink(thread: SlackThread): Promise<string | undefined> {
    const install = await this.installs.get(thread.team);
    if (!install) return undefined;
    try {
      const { permalink } = await this.api.call<{ permalink: string }>(
        "chat.getPermalink",
        install.botToken,
        { channel: thread.channel, message_ts: thread.threadTs },
      );
      return permalink;
    } catch {
      return undefined;
    }
  }
}
