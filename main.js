// --- Cloudflare Worker as Backend ---
// All payment operations (Cashfree, Manual UPI) and public stats
// are now handled by the FundVerse Cloudflare Worker. This avoids
// direct client-side interaction with Firestore for these operations,
// enhancing security and centralizing backend logic.
// Firestore itself is unaffected; it stays on the free Spark plan
// and continues to hold all donation data, accessed only by the Worker
// and the authenticated Admin Panel.

// --- Cloudflare Worker base URL ---
const WORKER_URL = "https://fundverse-worker.blueoceanstudiosindia.workers.dev";

async function callWorker(path, payload, method = "POST") {
  let resp;
  try {
    resp = await fetch(`${WORKER_URL}${path}`, {
  method,
  headers: {
    "Content-Type": "application/json",
  },
  ...(payload !== null && payload !== undefined
    ? { body: JSON.stringify(payload) }
    : {}),
});
  } catch (networkErr) {
    console.error(`Network error calling ${path}:`, networkErr);
    throw new Error("Could not reach the server. Check your connection and try again.");
  }

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(data.error || `Worker request to ${path} failed (${resp.status}).`);
  }
  return data;
}

// --- Constants ---
const goalAmount = 20000;
// Set to "production" only after your Worker is deployed with
// CASHFREE_ENV=production and live Cashfree keys.
const CASHFREE_MODE = "production";
const PENDING_KEY = "fundverse_pending_order";

// --- Loader Sentences ---
const lines = [
  "Empowering creativity — your support brings stories to life.",
  "Join the mission — every contribution fuels a dream.",
  "Together, we make imagination real.",
  "Fueling art, passion, and purpose — one contribution at a time.",
];

// --- Show Loader Once ---
function showLoading() {
  const loader = document.getElementById("loader");
  const textEl = document.getElementById("loading-text");
  const main = document.getElementById("main-content");

  if (!loader || !textEl || !main) {
    if (main) main.classList.remove("hidden");
    return;
  }

  const line = lines[Math.floor(Math.random() * lines.length)];
  textEl.textContent = "";
  let i = 0;

  function type() {
    if (i < line.length) {
      textEl.textContent += line.charAt(i);
      i++;
      setTimeout(type, 55);
    } else {
      setTimeout(() => {
        loader.style.opacity = "0";
        loader.style.transition = "opacity 0.9s ease";
        setTimeout(() => {
          loader.style.display = "none";
          main.classList.remove("hidden");
          main.style.opacity = "1";
        }, 800);
      }, 900);
    }
  }
  type();
}

// --- Payment Logic ---
document.addEventListener("DOMContentLoaded", () => {
  showLoading();

  const form = document.getElementById("donationForm");
  const progressBar = document.getElementById("progress-bar");
  const raisedAmount = document.getElementById("raised-amount");
  const paymentMethod = document.getElementById("payment-method");
  const cashfreeHint = document.getElementById("cashfree-hint");
  const phoneInput = document.getElementById("phone");
  const countryCodeSelect = document.getElementById("country-code");
  const consentCheckbox = document.getElementById("consent-checkbox");
  const contributeBtn = document.getElementById("contributeBtn");

  // --- Update Progress Bar ---
  // Reads a single public aggregate document from the Cloudflare Worker.
  async function updateProgress() {
    try {
      const stats = await callWorker("/public-stats", null, "GET");
      const total = Number(stats.totalRaised) || 0;
      const percent = Math.min((total / goalAmount) * 100, 100);
      progressBar.style.width = `${percent}%`;
      raisedAmount.textContent = `Raised: ₹${total.toLocaleString(
        "en-IN"
      )} / ₹${goalAmount.toLocaleString("en-IN")}`;
    } catch (err) {
      console.error("Error updating progress:", err);
      // Optionally, display a message to the user that stats could not be loaded
    }
  }

  // Cashfree is the only public payment method. Its checkout presents
  // the available UPI, card, net-banking, and other enabled options.
  if (paymentMethod) {
    paymentMethod.value = "cashfree";
    if (cashfreeHint) cashfreeHint.classList.remove("hidden");
    if (phoneInput) phoneInput.setAttribute("required", "required");
    if (contributeBtn) contributeBtn.textContent = "Proceed to Payment";
  }

  // --- Handle Form Submission ---
  if (form) {
    form.addEventListener("submit", async (e) => {
      e.preventDefault();

      const name = document.getElementById("name").value.trim();
      const email = document.getElementById("email").value.trim();
      const amount = parseFloat(document.getElementById("amount").value);
      const method = paymentMethod ? paymentMethod.value : "";
      const countryCode = countryCodeSelect ? countryCodeSelect.value : "+91";
      const phoneRaw = phoneInput.value.trim();
      const recaptchaResponse = window.grecaptcha ? window.grecaptcha.getResponse() : "";

      if (!name || !email || !amount || !method) {
        alert("Please fill all fields!");
        return;
      }

      if (!consentCheckbox || !consentCheckbox.checked) {
        alert("Please accept the Terms & Conditions, Privacy Policy, and Refund Policy to continue.");
        return;
      }

      if (window.grecaptcha && !recaptchaResponse) {
        alert("Please verify the reCAPTCHA before continuing.");
        return;
      }

      // Phone is optional for Manual UPI but, if entered, should
      // still be a plausible number. Digits-only check; length kept
      // loose (6-15) since the country code selector supports
      // multiple countries with differing local number lengths.
      if (phoneRaw && !/^[0-9]{6,15}$/.test(phoneRaw)) {
        alert("Please enter a valid mobile number (digits only).");
        return;
      }

      if (method === "cashfree") {
        if (!phoneRaw) {
          alert("Please enter your mobile number to continue with online payment.");
          return;
        }

        contributeBtn.disabled = true;
        contributeBtn.textContent = "Redirecting to payment...";

        try {
          // Ask the Cloudflare Worker to create a Cashfree order. The
          // Cashfree Client Secret / App ID never touch the browser —
          // the Worker creates the order server-side and returns
          // only a payment_session_id.
          const result = await callWorker("/create-order", {
            name,
            email,
            countryCode,
            phone: phoneRaw,
            amount,
            consentAccepted: true,
            recaptchaToken: recaptchaResponse,
          });

          const { paymentSessionId, orderId } = result;
          if (!paymentSessionId || !orderId) {
            throw new Error("Could not create payment order.");
          }

          // Save minimal donor info locally so the return page can
          // finish the flow after Cashfree redirects back.
          sessionStorage.setItem(
            PENDING_KEY,
            JSON.stringify({ orderId, name, email, amount })
          );

          const cashfree = window.Cashfree({ mode: CASHFREE_MODE });
          cashfree.checkout({
            paymentSessionId,
            redirectTarget: "_self",
          });
        } catch (error) {
          console.error("Cashfree order error:", error);
          alert(error.message || "Unable to start payment. Please try again.");
          if (window.grecaptcha) window.grecaptcha.reset();
          contributeBtn.disabled = false;
          contributeBtn.textContent = "Proceed to Payment";
        }
        return;
      }
    });
  }

  // --- Handle Cashfree Redirect Back (order_id in URL) ---
  async function handleCashfreeReturn() {
    const params = new URLSearchParams(window.location.search);
    const orderId = params.get("order_id");
    if (!orderId) return;

    let finalStatus = "PENDING";
    let verificationError = null;

    // Cashfree can take a short time to finalise an attempt. Retry a few
    // times before leaving the order ID in the URL for a later refresh.
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const result = await callWorker("/verify-payment", { orderId });
        finalStatus = result.status || "PENDING";
        verificationError = null;
        if (finalStatus !== "PENDING") break;
      } catch (error) {
        verificationError = error;
      }

      if (attempt < 3) {
        await new Promise((resolve) => setTimeout(resolve, [1500, 3000, 5000][attempt]));
      }
    }

    if (finalStatus === "SUCCESS") {
      alert("🎉 Thank you for your contribution! Your contribution will reflect shortly.");
      sessionStorage.removeItem(PENDING_KEY);
      window.history.replaceState({}, document.title, window.location.pathname);
    } else if (finalStatus === "FAILED") {
      alert("Payment failed or was cancelled. If money was deducted, contact us before trying again.");
      sessionStorage.removeItem(PENDING_KEY);
      window.history.replaceState({}, document.title, window.location.pathname);
    } else if (verificationError) {
      console.error("Payment verification error:", verificationError);
      alert("We couldn't verify your payment yet. Your order is saved. Refresh this page later to check again. If money was deducted, do not pay again.");
    } else {
      alert("Your payment is still processing. Your order is saved. Refresh this page later to check again. Please do not pay again while it is pending.");
    }

    updateProgress(); // Update progress bar after Cashfree return
  }

  // --- Footer (no colors) ---
  const footer = document.getElementById("footer");
  if (footer)
    footer.innerHTML = `© FundVerse ${new Date().getFullYear()} | Managed by Blue Ocean Studios India | Made in India 🇮🇳 | Created by Kushal Mitra & AI`;

  updateProgress();
  handleCashfreeReturn();
});
