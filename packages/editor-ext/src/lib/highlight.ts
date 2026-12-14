import {
  Highlight as TiptapHighlight,
  type HighlightOptions,
} from "@tiptap/extension-highlight";
import { sanitizeCssColor } from "./utils";

export const Highlight = TiptapHighlight.extend<HighlightOptions>({
  addAttributes() {
    return {
      ...this.parent?.(),
      color: {
        default: null,
        parseHTML: (element) =>
          sanitizeCssColor(
            element.getAttribute("data-color") || element.style.backgroundColor,
          ),
        renderHTML: (attributes) => {
          const safeColor = sanitizeCssColor(attributes.color);
          if (!safeColor) {
            return {};
          }

          return {
            "data-color": safeColor,
            style: `background-color: ${safeColor}; color: inherit`,
          };
        },
      },
      colorName: {
        default: null,
        parseHTML: (element) =>
          element.getAttribute("data-highlight-color-name") || null,
        renderHTML: (attributes) => {
          if (!attributes.colorName) {
            return {};
          }
          return {
            "data-highlight-color-name": attributes.colorName.toLowerCase(),
          };
        },
      },
    };
  },
});
