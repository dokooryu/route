export interface OcrLine { text: string; confidence: number; numericConfidence: number }
export interface OcrDocument {
  imageUrl: string;
  lines: OcrLine[];
  confidence: number;
  truncated: boolean;
}
export interface OcrInput { url: string; body: Uint8Array }
