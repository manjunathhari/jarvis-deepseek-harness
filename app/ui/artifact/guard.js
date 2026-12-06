// Loaded first in every artifact page. WebRTC can reach the network around the
// Content-Security-Policy, so it is taken away. (Fetch, images, scripts and
// sockets are already refused by the CSP unless the user allowed the network.)
(() => {
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel', 'RTCSessionDescription', 'RTCIceCandidate']) {
    try { Object.defineProperty(window, name, { value: undefined, configurable: false, writable: false }) } catch { /* already gone */ }
  }
})()
