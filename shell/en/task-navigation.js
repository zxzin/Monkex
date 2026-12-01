/* Exact Codex navigation; read receipts stay bound to the clicked result version. */
(function(scope){
  class TaskNavigation {
    constructor({api,getCard,isConnected,onPending=()=>{},onOpened=()=>{},onRead=()=>{},onError=()=>{},readPlay}){
      Object.assign(this,{api,getCard,isConnected,onPending,onOpened,onRead,onError,readPlay});
      this.revision=0;this.pending=null;this.queue=Promise.resolve();
    }
    navigate(id,{acknowledge=true}={}){
      if(this.pending?.id===id)return this.pending.promise;
      if(!this.isConnected(id)){this.onError('Reconnect to open this task. Unread results are preserved.');return Promise.resolve(false);}
      const revision=++this.revision;
      const clicked=this.getCard(id);
      const isAg=clicked?.provider==='antigravity'||id.startsWith('ag:');
      const version=acknowledge&&!isAg&&clicked?.input_request?.pending!==true&&clicked?.unread&&clicked.status!=='running'?clicked.pending_result_version:null;
      this.onPending(id);
      // Serialize OS dispatches and skip superseded queued clicks so the final target wins.
      const promise=this.queue.then(async()=>{
        if(revision!==this.revision)return false;
        const current=this.getCard(id);
        if(version&&current?.pending_result_version===version)this.readPlay?.arm(current);
        const opened=await this.api('/api/threads/'+encodeURIComponent(id)+'/open',{});
        if(opened?.ok!==true)throw Error(isAg?'Antigravity could not confirm the conversation. Try again.':'Codex has not confirmed opening. Please retry.');
        if(revision!==this.revision){this.readPlay?.cancel(id);return false;}
        this.onOpened(id,opened);
        const matches=card=>card?.input_request?.pending!==true&&card?.unread&&card.status!=='running'&&card.pending_result_version===version;
        if(!version||!matches(this.getCard(id))){this.readPlay?.cancel(id);return true;}
        try{
          const receipt=await this.api('/api/threads/'+encodeURIComponent(id)+'/ack',{version});
          if(receipt?.ok!==true)throw Error('Save acknowledgement missing');
          this.readPlay?.setWeeklyHarvest?.(receipt.weekly_harvest);
          const card=this.getCard(id);
          if(matches(card)){
            card.unread=false;card.pending_result_version=null;
            this.readPlay?.confirm({threadId:id,version},card);
            this.onRead(id);
          }else this.readPlay?.cancel(id);
        }catch(error){
          this.readPlay?.cancel(id);
          this.onError('Opened Codex; could not save read status: '+error.message);
        }
        return true;
      }).catch(error=>{
        this.readPlay?.cancel(id);
        if(revision===this.revision)this.onError('Could not open task: '+error.message);
        return false;
      }).finally(()=>{
        if(revision===this.revision){this.pending=null;this.onPending(null);}
      });
      this.pending={id,promise};this.queue=promise;
      return promise;
    }
  }
  if(typeof module!=='undefined'&&module.exports)module.exports=TaskNavigation;
  scope.WorkTwinTaskNavigation=TaskNavigation;
})(typeof window!=='undefined'?window:globalThis);
