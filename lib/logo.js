import figlet from "figlet";

export function logo(text = "ImgWall") {
  return figlet.textSync(text, { font: "Sub-Zero", horizontalLayout: "fitted" });
}
