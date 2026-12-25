export type Word = { start: number; end: number; text: string };

export type Segment = { start: number; end: number; text: string; words?: Word[] };

export type DisplayMode = "phrase" | "word" | "karaoke";

export type Style = {
  font_family: string;
  font_size: number;
  bold: boolean;
  italic: boolean;
  uppercase: boolean;
  text_color: string;
  outline_color: string;
  outline_width: number;
  shadow_offset: number;
  shadow_color: string;
  bg_color: string;
  bg_opacity: number;
  bg_padding: number;
  bg_radius: number;
  /** The background is as wide as the words. Absent in old projects: the whole box. */
  bg_fit?: boolean;
  alignment: "left" | "center" | "right";
  fade_in_ms: number;
  fade_out_ms: number;
  mode: DisplayMode;
  words_per_chunk: number;
  active_word_color: string;
};

export type Position = { x_pct: number; y_pct: number };
export type Size = { w_pct: number; h_pct: number };

export type AspectPreset = "source" | "9:16" | "16:9" | "1:1" | "4:5";
export type CropAnchor = "left" | "center" | "right" | "top" | "bottom";
export type CustomCrop = { x_pct: number; y_pct: number; w_pct: number; h_pct: number };

export type CanvasConfig = {
  mode: "preset" | "custom";
  preset: AspectPreset;
  crop_anchor: CropAnchor;
  custom: CustomCrop;
  bg_color: string;
};
