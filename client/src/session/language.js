// A guess at the language of a profile text. The grid doesn't tell viewers which
// language someone uses (only scripts can ask), and most people leave the
// profile's Languages field empty, so the text they wrote is the next best sign.

// Languages told by their script alone
const SCRIPTS = [
  ["Japanese", /[぀-ヿ]/g],
  ["Korean", /[가-힯]/g],
  ["Chinese", /[一-鿿]/g],
  ["Ukrainian", /[іїєґ]/gi],
  ["Russian", /[Ѐ-ӿ]/g],
  ["Greek", /[Ͱ-Ͽ]/g],
  ["Arabic", /[؀-ۿ]/g],
  ["Hebrew", /[֐-׿]/g],
  ["Thai", /[฀-๿]/g],
];

// Frequent short words; one in several lists counts for each of them
const WORDS = Object.entries({
  English: "the and you are is not with my for this that have of to it me your but if",
  Norwegian: "jeg og ikke det er på en med til av som meg deg noe hva har vil bare hei",
  Danish: "jeg og ikke det er på en med til af som mig dig noget hvad har vil bare hej",
  Swedish: "jag och inte det är på en med till av som mig dig något vad har vill bara hej",
  German: "ich und nicht das ist die der ein mit zu auf mich du sie wir aber auch bin für",
  Dutch: "ik en niet het is de een met van op mij je zijn maar ook ben voor dat wij",
  French: "je et pas le est la les un une avec de des moi vous nous mais suis pour que",
  Spanish: "yo y no el es la los un una con de que me soy pero para por muy mi",
  Portuguese: "eu e não o é a os um uma com de que me sou mas para por muito meu",
  Italian: "io e non il è la gli un una con di che mi sono ma per molto mio sei",
  Polish: "ja i nie to jest w na się z do mnie jestem ale dla jak co mam czy",
  Turkish: "ben ve değil bir bu için ile çok ama ne var yok benim sen da de",
}).map(([name, words]) => [name, new Set(words.split(" "))]);

/** "German", or "Norwegian or Danish" when the text fits both; "" when there is too little to go by. */
export function guessLanguage(text) {
  const t = String(text || "").replace(/\b(https?|secondlife):\S+/gi, " ");
  const letters = (t.match(/\p{L}/gu) || []).length;
  for (const [name, re] of SCRIPTS) {
    const n = (t.match(re) || []).length;
    if (n >= 4 && n >= letters * (name === "Ukrainian" ? 0.03 : 0.2)) return name;
  }
  const words = t.toLowerCase().match(/\p{L}+/gu) || [];
  const scores = WORDS.map(([name, set]) => [name, words.filter((w) => set.has(w)).length]);
  const best = Math.max(...scores.map(([, n]) => n));
  if (best < 3 || best < words.length * 0.12) return "";
  const top = scores.filter(([, n]) => n === best).map(([name]) => name);
  return top.length <= 2 ? top.join(" or ") : "";
}
