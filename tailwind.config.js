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
      keyframes: {
        // the choreo viewer's "‹ −5" skip flash popping in (it fades out with a transition, so no
        // fill mode: the animation mustn't hold the opacity)
        "seek-pop": {
          "0%": { opacity: "0", transform: "scale(0.85)" },
          "100%": { opacity: "1", transform: "scale(1)" },
        },
        // its skip buttons when Shift changes their step: a quick bounce
        "skip-pop": {
          "0%": { transform: "scale(1)" },
          "40%": { transform: "scale(1.3)" },
          "100%": { transform: "scale(1)" },
        },
      },
      animation: {
        "seek-pop": "seek-pop 0.15s ease-out",
        "skip-pop": "skip-pop 0.25s ease-out",
      },
      fontFamily: {
        sans: ["Inter", "Noto Sans JP", "system-ui", "sans-serif"],
        jp: ["Noto Sans JP", "Hiragino Sans", "Meiryo", "sans-serif"],
      },
    },
  },
  plugins: [],
};
