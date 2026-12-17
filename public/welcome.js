const $=id=>document.getElementById(id)
const show=(id,yes=true)=>$(id).hidden=!yes

export function welcome({api,onGuest,onHost,admit,available,report}) {
  const post=(path,body)=>api('/api/'+path,{method:'POST',body})
  let ticket,waitingTimer,listTimer,busy=false,deciding=false,activeList=false,revision=0,invited=false
  function message(text='') {
    $('entryError').textContent=text
    show('entryError',!!text)
  }
  function panel(name) {
    for(const id of ['guest','host','wait']) show(id+'Panel',name===id)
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
    finally { loading(false); $('joinText').textContent='Join as guest' }
  }
  async function poll(current,name) {
    try {
      const result=await post('lobby/poll',{ticket:current})
      if(ticket!==current)return
      if(result.status==='admitted') {
        ticket=null
        invited=true
        show('hostPrompt',false)
        return connect(name,result)
      }
      if(result.status==='declined') {
        ticket=null
        guestForm()
        return message('The host declined this request.')
      }
      message()
    } catch(error) {
      if(ticket!==current)return
      if(error.status===410) {
        ticket=null
        guestForm()
        return message('Your request expired. Please join again.')
      }
      message('Connection lost. Trying again…')
    }
    waitingTimer=setTimeout(()=>poll(current,name),1800)
  }
  $('cancelWait').onclick=()=>{
    clearTimeout(waitingTimer)
    if(ticket) void post('lobby/cancel',{ticket}).catch(()=>{})
    ticket=null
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
      ticket=result.ticket
      panel('wait')
      void poll(ticket,name)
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
      panel('guest')
      show('hostPrompt',!invited)
      loading(false)
    },
    host(signedIn) {
      activeList=signedIn
      if(!signedIn)draw([])
      void refresh()
    },
    refresh
  }
}
