// Parcel music for one account without 3D graphics: the parcel's music stream,
// as the account with the 3D view plays it (ui/media-ui.js), but no sounds and no
// video. main.js lets one account at a time stream, 3D or not.
import { ParcelMedia } from "../audio/media.js";

export class HeadlessMusic {
  /**
   * @param agent     the account's Agent
   * @param volumes   () => { music, muted }
   * @param onChange  called when the stream starts, stops or fails
   */
  constructor(agent, { volumes, onChange }) {
    this.agent = agent;
    this.media = new ParcelMedia({
      streamUrl: (url, opts) => agent.caps.mediaUrl(url, opts),
      setMediaTexture: () => {},
      // quiet until made: the first parcel is read below, before anyone is told
      onChange: () => this.ready && onChange(),
    });
    // nothing starts by itself: the account streams once asked to (then follows it from parcel to parcel)
    this.media.autoPlayMusic = false;
    this.media.autoPlayMedia = false;
    this.applyVolumes(volumes());
    this.offs = [
      agent.on("parcel", (p) => this.media.setParcel(p)),
      agent.on("teleport", (t) => {
        // as with 3D: the stream stops on leaving and the new parcel's music starts if it is still wanted
        if (t.state === "start") this.media.stopMusic();
        else if (t.state === "failed") agent.requestAgentParcel?.();
      }),
    ];
    if (agent.parcel) this.media.setParcel(agent.parcel);
    this.ready = true;
  }

  applyVolumes({ music, muted }) {
    this.media.setVolumes({ music, media: 0, muted });
  }

  dispose() {
    for (const off of this.offs) if (typeof off === "function") off();
    this.media.clear();
  }
}
