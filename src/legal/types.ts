export interface LegalBlock {
  type: 'h1' | 'h2' | 'h3' | 'p' | 'li' | 'oli';
  /** The block's plain text (Markdown bold markers removed). */
  text: string;
  /** The text in order, split into plain and bold runs; the texts concatenate to `text`. */
  runs: { text: string; bold: boolean }[];
}

export interface LegalDoc {
  version: string;
  effective: string;
  blocks: LegalBlock[];
}
