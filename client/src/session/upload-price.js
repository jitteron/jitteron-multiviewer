// The grid's price for one upload, from the simulator's economy data.

/** Price per upload (EconomyDataRequest), or null when unknown. */
export async function uploadPrice(agent, timeout = 4000) {
  if (agent.economy) return agent.economy.PriceUpload ?? null;
  const p = new Promise((resolve) => {
    let off = null;
    const timer = setTimeout(() => {
      off?.();
      resolve(null);
    }, timeout);
    off = agent.on("economy", (e) => {
      clearTimeout(timer);
      off();
      resolve(e?.PriceUpload ?? null);
    });
  });
  agent.region?.circuit.send("EconomyDataRequest", {}, true);
  return p;
}
