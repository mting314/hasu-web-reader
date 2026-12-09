/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],
  darkMode: "class",
  theme: {
    extend: {
      screens: {
        // the choreo viewer's side-by-side layout; narrower or shorter screens (phones, either way
        // up) stack the stage, the transport and the settings like a video app
        wide: { raw: "(min-width: 768px) and (min-height: 520px)" },
        // landscape phones: too short to pin the stage while the settings scroll under it
        short: { raw: "(max-height: 519px)" },
        // touch screens: bigger targets, touch gestures instead of keyboard shortcuts
        touch: { raw: "(pointer: coarse)" },
      },
      fontFamily: {
        sans: ["Inter", "Noto Sans JP", "system-ui", "sans-serif"],
        jp: ["Noto Sans JP", "Hiragino Sans", "Meiryo", "sans-serif"],
      },
    },
  },
  plugins: [],
};
