import { TableHeader as TiptapTableHeader } from "@tiptap/extension-table";
import { sanitizeCssColor } from "../utils";

export const TableHeader = TiptapTableHeader.extend({
  name: "tableHeader",
  content:
    "(paragraph | heading | bulletList | orderedList | taskList | blockquote | callout | image | video | audio | subpages | attachment | mathBlock | details | codeBlock)+",

  addAttributes() {
    return {
      ...this.parent?.(),
      backgroundColor: {
        default: null,
        parseHTML: (element) =>
          sanitizeCssColor(
            element.style.backgroundColor ||
              element.getAttribute("data-background-color"),
          ),
        renderHTML: (attributes) => {
          const safeColor = sanitizeCssColor(attributes.backgroundColor);
          if (!safeColor) {
            return {};
          }
          return {
            style: `background-color: ${safeColor}`,
            "data-background-color": safeColor,
          };
        },
      },
      backgroundColorName: {
        default: null,
        parseHTML: (element) =>
          element.getAttribute("data-background-color-name") || null,
        renderHTML: (attributes) => {
          if (!attributes.backgroundColorName) {
            return {};
          }
          return {
            "data-background-color-name":
              attributes.backgroundColorName.toLowerCase(),
          };
        },
      },
    };
  },
});
