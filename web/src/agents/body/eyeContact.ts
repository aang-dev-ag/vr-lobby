import type { Vec3Tuple } from '../../protocol/packets.ts';
import type { Puppets } from '../../world/puppets/puppets.ts';

/**
 * Eye contact: while the player holds a control to speak to an agent that has a body, that body looks them in the
 * eyes, and goes back to what it did when they let go. Only then, and only its head (`Puppets.setGaze`, which lays
 * it over what the puppet is told and loses none of that).
 *
 * Nothing is kept here but which body it is, and nothing is sent: the page says every frame who is spoken to and
 * where the player's head is, so the body follows the head, and it ends by itself when the talk ends or is thrown
 * away, when the player turns to another agent, and when the body or its conversation goes. The friend sees it as
 * they see every turn of a puppet (`world_actor`), whatever the build of their page.
 *
 * A body is one player's, and only that player speaks to its agent, so two players never hold a button to the
 * same body; of one player's controls the talk knows one holder (`AgentTalk`). Were there ever two, the one that
 * called last would be looked at.
 */
export class EyeContact {
  private body: string | null = null;

  constructor(private readonly puppets: Pick<Puppets, 'setGaze'>) {}

  /** The body that looks at the player now, if one does. */
  get with(): string | null {
    return this.body;
  }

  /**
   * Once a frame, before the puppets' own. `body`: the puppet of the agent the player speaks to while they hold
   * the control; null when they hold none, or that agent has no body. `head`: the player's head in the room.
   */
  update(body: string | null, head: Vec3Tuple): void {
    if (this.body !== null && this.body !== body) this.puppets.setGaze(this.body, null);
    this.body = body !== null && this.puppets.setGaze(body, head) ? body : null;
  }
}
