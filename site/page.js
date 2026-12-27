const clips = [...document.querySelectorAll("[data-clip]")];
const links = [...document.querySelectorAll(".strip a")];
const head = document.getElementById("playhead");

/** Where the playhead stands: in the clip that is read, as far as it has been read. */
function follow() {
  const line = innerHeight * 0.4;
  const tops = clips.map((c) => c.getBoundingClientRect().top);
  let i = tops.findLastIndex((t) => t <= line);
  if (i < 0) i = 0;
  const end = tops[i + 1] ?? document.documentElement.getBoundingClientRect().bottom - innerHeight + line;
  const start = i === 0 ? line - scrollY : tops[i];
  const p = Math.min(1, Math.max(0, (line - start) / (end - start)));
  const box = links[i].getBoundingClientRect();
  head.style.transform = `translateX(${Math.min(innerWidth - 3, box.left + box.width * p)}px)`;
  links.forEach((a, n) => (n === i ? a.setAttribute("aria-current", "true") : a.removeAttribute("aria-current")));
}
let due = 0;
const soon = () => { due ||= requestAnimationFrame(() => { due = 0; follow(); }); };
addEventListener("scroll", soon, { passive: true });
addEventListener("resize", soon);
addEventListener("load", follow);
follow();

for (const b of document.querySelectorAll("[data-copy]")) {
  b.addEventListener("click", async () => {
    const from = document.getElementById(b.dataset.copy);
    try {
      await navigator.clipboard.writeText(from.textContent.trim());
      b.textContent = "Copied";
    } catch {
      getSelection().selectAllChildren(from);
      b.textContent = "Selected";
    }
    setTimeout(() => (b.textContent = "Copy"), 1800);
  });
}

// The examples play while they are seen.
if (!matchMedia("(prefers-reduced-motion: reduce)").matches) {
  const seen = new IntersectionObserver((all) => all.forEach((e) => (e.isIntersecting ? e.target.play().catch(() => {}) : e.target.pause())), { threshold: 0.25 });
  document.querySelectorAll("[data-loop]").forEach((v) => seen.observe(v));
} else {
  document.querySelectorAll("[data-loop]").forEach((v) => (v.controls = true));
}
