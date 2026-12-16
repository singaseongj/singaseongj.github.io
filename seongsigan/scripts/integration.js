const API_BASE = "/seongsigan/api"; // the 성시간 Worker, served on this site by a Workers route

export async function sendToLLM(userMessage){
  try{
    const res = await fetch(`${API_BASE}/chat`, {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({ message: userMessage })
    });
    if(!res.ok) throw new Error(`status ${res.status}`);
    return await res.json();
  }catch(err){
    console.error('LLM request failed', err);
    return null; // fallback to mock
  }
}

export async function checkHealth(){
  try{
    const res = await fetch(`${API_BASE}/health`);
    return res.ok;
  }catch(_){
    return false;
  }
}
