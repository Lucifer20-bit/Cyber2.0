const form = document.querySelector("#demo-form");
const status = document.querySelector("#demo-status");

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const button = form.querySelector("button");
  const payload = Object.fromEntries(new FormData(form));
  button.disabled = true;
  status.textContent = "Sending request…";
  try {
    const response = await fetch("/api/demo-request", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "The request could not be sent.");
    form.reset();
    status.textContent = "Thank you. Your demo request has been received.";
  } catch (error) {
    status.textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
