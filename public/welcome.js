const $=id=>document.getElementById(id)
const show=(id,yes=true)=>$(id).hidden=!yes
const waitingKey='gah-waiting'
export const greetings=[
  'Welcome',
  'Hey you',
  'What’s up?',
  'Good to see you!',
  'Ciao',
  'Yoooooo',
  'Aloha',
  'Hey there!',
  'Oh, hi!',
  'Look who’s here!',
  'There you are!',
  'Howdy!',
  'Bonjour!',
  '¡Hola!',
  'Hoi!',
  'Hey, stranger!',
  'Ahoy!',
  'Hiya!',
  'Ready to talk?',
  'Mic check!',
  'You made it!',
  'Fancy a chat?'
]
export const quips=[
  'Maybe he’s running late…',
  'Maybe he’s still asleep…',
  'Maybe he’s surfing?',
  'Maybe he’s in the shower?',
  'His coffee needs a coffee.',
  'He’s ironing half a shirt.',
  'He’s in an all-hands of one.',
  'He’s rehearsing a casual hello.',
  'His AI booked him twice.',
  'His mic has stage fright.',
  'He’s moving laundry out of shot.',
  'He’s on hold with himself.',
  'The cat has the good chair.',
  'He’s waiting for board approval.',
  'The board is also Haris.',
  'He’s fixing his 4K hair.',
  'He’s naming a file final_v9.',
  'He’s untangling wireless earbuds.',
  'One person. Six calendars.',
  'He’s looking for a quiet snack.',
  'His AI agent hired a human.',
  'He’s on take 12 of “welcome”.',
  'He’s muting the neighbour’s dog.',
  'He’s giving himself a raise.',
  'He’s looking for the right tab.',
  'His camera prefers the ceiling.',
  'He’s still counting “one, two”…',
  'His one-person team is split.',
  'Maybe he’s making more coffee?'
]

// Draw without replacement. Only the line numbers are remembered, so a
// refresh can pick up the shuffle without saving any guest or room details.
export function makePicker(lines,key,storage) {
  const indexes=lines.map((_,i)=>i)
  let seen=[]
  try {
    storage??=localStorage
    const saved=JSON.parse(storage.getItem(key))
    if(Array.isArray(saved)) seen=saved
  } catch {} // Keep shuffling in memory if site storage is unavailable.
  return ()=>{
    let choices=indexes.filter(i=>!seen.includes(i))
    if(!choices.length) {
      choices=indexes.filter(i=>i!==seen.at(-1)||indexes.length===1)
      seen=[]
    }
    const next=choices[Math.floor(Math.random()*choices.length)]
    seen.push(next)
    try { storage?.setItem(key,JSON.stringify(seen)) } catch {}
    return lines[next]
  }
}

function playIntro(done) {
  const text=$('buildText')
  const command=text.textContent
  const chart=$('growthChart')
  const line=$('growthLine')
  const tip=$('growthTip')
  const distance=line.getTotalLength()
  const typeMs=command.length*40
  const graphMs=1250
  let frame,start
  function draw(fraction) {
    const length=distance*fraction
    const {x,y}=line.getPointAtLength(length)
    line.setAttribute('stroke-dasharray',length+' '+distance)
    tip.setAttribute('transform','translate('+x+' '+y+')')
  }
  function finish() {
    cancelAnimationFrame(frame)
    text.textContent=command
    draw(1)
    chart.removeAttribute('hidden')
  }
  function animate(now) {
    start??=now
    const elapsed=now-start
    if(elapsed<typeMs) {
      text.textContent=command.slice(0,1+Math.floor(elapsed/40))
    } else if(elapsed<typeMs+graphMs) {
      text.textContent=command
      const t=(elapsed-typeMs)/graphMs
      draw(1-(1-t)**1.4)
      chart.removeAttribute('hidden')
    } else {
      finish()
      done()
      return
    }
    frame=requestAnimationFrame(animate)
  }
  chart.setAttribute('hidden','')
  text.textContent=''
  frame=requestAnimationFrame(animate)
  return finish
}

function startTyping(waiting) {
  const text=$(waiting?'waitingQuip':'greeting')
  const motion=matchMedia('(prefers-reduced-motion: reduce)')
  const pick=waiting?makePicker(quips,'gah-quips'):makePicker(greetings,'gah-greetings')
  const firstVisit=!waiting&&!text.dataset.first
  let line=waiting||firstVisit?pick():text.dataset.first
  if(firstVisit) {
    text.dataset.first=line
    // Give assistive technology a stable heading instead of per-letter updates.
    text.parentElement.setAttribute('aria-label',line)
  }
  let timer,finishIntro,length=0,erasing=false
  function type() {
    length+=erasing?-1:1
    text.textContent=line.slice(0,length)
    if(length===line.length) {
      erasing=true
      timer=setTimeout(type,waiting?2600:3600)
    } else if(!length) {
      line=pick()
      erasing=false
      timer=setTimeout(type,260)
    } else timer=setTimeout(type,erasing?24:55)
  }
  function reset() {
    clearTimeout(timer)
    finishIntro?.()
    finishIntro=null
    length=0
    erasing=false
    if(motion.matches) text.textContent=line
    else type()
  }
  if(firstVisit&&document.querySelector('.welcomeArt[data-terminal]')&&!motion.matches) {
    finishIntro=playIntro(()=>{finishIntro=null;type()})
  } else reset()
  motion.addEventListener('change',reset)
  return ()=>{
    clearTimeout(timer)
    finishIntro?.()
    motion.removeEventListener('change',reset)
    text.textContent=''
  }
}

function savedRequest() {
  try {
    const saved=JSON.parse(sessionStorage.getItem(waitingKey))
    if(typeof saved?.ticket==='string' && saved.ticket && typeof saved.name==='string' && saved.name.trim()) return saved
  } catch {} // Joining still works if browser storage is disabled.
}

export function welcome({api,onGuest,onHost,admit,available,report}) {
  const post=(path,body)=>api('/api/'+path,{method:'POST',body})
  let ticket,waitingTimer,stopTyping,listTimer,busy=false,deciding=false,activeList=false,revision=0,invited=false
  function message(text='') {
    $('entryError').textContent=text
    show('entryError',!!text)
  }
  function panel(name) {
    stopTyping?.()
    for(const id of ['guest','host','wait']) show(id+'Panel',name===id)
    stopTyping=name==='host'||$('welcome').hidden?null:startTyping(name==='wait')
    message()
  }
  function signIn() {
    panel('host')
    $('hostName').value=$('hostName').value.trim()||'Haris'
    $('password').focus()
  }
  function guestForm() {
    panel('guest')
    $('password').value=''
    $('guestName').focus()
  }
  function loading(value) {
    busy=value
    for(const id of ['joinGuest','showHost','showGuest','signIn','guestName','hostName','password']) $(id).disabled=value
  }
  $('showHost').onclick=signIn
  $('showGuest').onclick=guestForm
  $('hostForm').onsubmit=async event=>{
    event.preventDefault()
    if(busy) return
    const name=$('hostName').value.trim()
    if(!name) return message('Enter your name.')
    message()
    loading(true)
    try {
      const {token}=await post('login',{password:$('password').value})
      $('password').value=''
      onHost(name,token)
      panel('guest')
    } catch(error) {
      message(error.message)
      $('password').value=''
    } finally { loading(false) }
  }
  async function connect(name,invitation) {
    panel('guest')
    loading(true)
    $('joinText').textContent='Joining…'
    try { await onGuest(name,invitation) }
    catch(error) { message(error.message) }
    finally {
      if($('welcome').hidden) stopTyping?.()
      loading(false)
      $('joinText').textContent='Join as guest'
    }
  }
  function wait(current,name) {
    ticket=current
    $('guestName').value=name
    try { sessionStorage.setItem(waitingKey,JSON.stringify({ticket,name})) } catch {}
    panel('wait')
    void poll(ticket,name)
  }
  function clearRequest() {
    clearTimeout(waitingTimer)
    ticket=null
    try { sessionStorage.removeItem(waitingKey) } catch {}
  }
  async function poll(current,name) {
    try {
      const result=await post('lobby/poll',{ticket:current})
      if(ticket!==current)return
      if(result.status==='admitted') {
        clearRequest()
        invited=true
        show('hostPrompt',false)
        return connect(name,result)
      }
      if(result.status==='declined') {
        clearRequest()
        guestForm()
        return message('The host declined this request.')
      }
      message()
    } catch(error) {
      if(ticket!==current)return
      if(error.status===410) {
        clearRequest()
        guestForm()
        return message('Your request expired. Please join again.')
      }
      message('Connection lost. Trying again…')
    }
    waitingTimer=setTimeout(()=>poll(current,name),1800)
  }
  $('cancelWait').onclick=()=>{
    if(ticket) void post('lobby/cancel',{ticket}).catch(()=>{})
    clearRequest()
    guestForm()
  }
  $('guestForm').onsubmit=async event=>{
    event.preventDefault()
    if(busy||ticket) return
    const name=$('guestName').value.trim()
    if(!name) return message('Enter your name.')
    if(invited) return connect(name)
    message()
    loading(true)
    try {
      const result=await post('lobby/request',{name})
      wait(result.ticket,name)
    } catch(error) { message(error.message) }
    finally { loading(false) }
  }

  // Never rebuild the buttons under a pointer on an unchanged poll.
  const list=$('requests')
  let previous=''
  function draw(rows) {
    const current=JSON.stringify(rows)
    if(current===previous) return
    previous=current
    list.replaceChildren()
    show('waitingGuests',rows.length>0)
    for(const {id,name} of rows) {
      const line=document.createElement('div')
      const label=document.createElement('strong')
      label.textContent=name
      line.append(label)
      for(const yes of [false,true]) {
        const button=document.createElement('button')
        button.className=yes?'primary':'text'
        button.textContent=yes?'Let in':'Decline'
        button.onclick=async()=>{
          if(deciding||!available())return
          deciding=true
          for(const node of list.querySelectorAll('button')) node.disabled=true
          try {
            const room=yes?await admit():undefined
            if(yes&&!room)return
            await post('lobby/decision',{id,admit:yes,room})
            draw([])
          } catch(error) { report(error.message) }
          finally {
            deciding=false
            for(const node of list.querySelectorAll('button')) node.disabled=false
            refresh()
          }
        }
        line.append(button)
      }
      list.append(line)
    }
  }
  async function refresh() {
    clearTimeout(listTimer)
    const version=++revision
    if(!activeList)return
    if(!available())draw([])
    else if(!deciding) {
      try {
        const rows=await api('/api/lobby/waiting')
        if(version===revision)draw(available()?rows:[])
      } catch(error) {
        if(version!==revision)return
        draw([])
        if(error.status===401) {
          report('Your host session expired. Sign in again to admit guests.')
          activeList=false
        }
      }
    }
    if(version===revision&&activeList)listTimer=setTimeout(refresh,2400)
  }
  return {
    open(hasInvitation) {
      invited=hasInvitation
      show('hostPrompt',!invited)
      loading(false)
      if(invited) clearRequest()
      else {
        if(ticket) return
        const saved=savedRequest()
        if(saved) return wait(saved.ticket,saved.name)
      }
      panel('guest')
    },
    host(signedIn) {
      activeList=signedIn
      if(!signedIn)draw([])
      void refresh()
    },
    refresh
  }
}
