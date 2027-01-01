export type EditorOriginalSource = {
  imagePath: string;
  imageUrl?: string;
  localPath?: string;
};

export type EditorOriginalResult = { requestId: string } & (
  EditorOriginalSource | { error: string }
);
