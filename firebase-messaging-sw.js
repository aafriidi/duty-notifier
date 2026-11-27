/* Receives duty push notifications while the app is closed. Keep this file at the site root. */
importScripts("https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js");
firebase.initializeApp({
  apiKey: "AIzaSyDQTert6h_QbEdlgBteLDvFXHgo5Ldfk2Y",
  authDomain: "duty-cmc.firebaseapp.com",
  projectId: "duty-cmc",
  messagingSenderId: "453740938277",
  appId: "1:453740938277:web:b2ecb240d529bd7c35abcc"
});
// Messages that carry a "notification" payload are shown automatically by the SDK.
firebase.messaging();
